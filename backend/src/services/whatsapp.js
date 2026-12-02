// Notifikasi WhatsApp lewat GOWA: transaksi masuk & alert perangkat.
// Pesan ditulis ke outbox (whatsapp_messages) lalu dikirim worker dengan retry, sehingga tidak hilang
// saat server GOWA / perangkat WhatsApp sedang terputus.
import { badRequest, notFound, truncate } from '../lib/util.js';
import { parseWaRecipients } from '../lib/phone.js';

const BACKOFF_SECONDS = [30, 60, 120, 300, 900, 1800];
const MAX_ATTEMPTS = 6;
const STUCK_MINUTES = 5;
const SEND_GAP_MS = 300;

const TZ_ABBR = { 'Asia/Jakarta': 'WIB', 'Asia/Pontianak': 'WIB', 'Asia/Makassar': 'WITA', 'Asia/Jayapura': 'WIT' };

export const rupiah = (n) => `Rp${Number(n).toLocaleString('id-ID')}`;

export function formatWaTime(value, tz) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  const text = new Intl.DateTimeFormat('id-ID', {
    timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
  return `${text} ${TZ_ABBR[tz] ?? tz}`;
}

/** Isi pesan WhatsApp untuk transaksi masuk. */
export function transactionMessage(trx, { tz = 'Asia/Jakarta', business = '', linkBase = '' } = {}) {
  const lines = [`💰 *Transfer masuk*${business ? ` — ${business}` : ''}`, `*${rupiah(trx.amount)}*`];
  lines.push(`Dari: ${trx.sender_name || '-'}`);
  lines.push(`Ke: ${[trx.bank_code, trx.account_alias].filter(Boolean).join(' · ') || '-'}`);
  lines.push(`Waktu: ${formatWaTime(trx.transaction_time ?? trx.received_time, tz)}`);
  if (trx.reference_number) lines.push(`Ref: ${trx.reference_number}`);
  lines.push(`Kode: ${trx.transaction_code}`);
  if (linkBase) lines.push('', `${linkBase}/transactions/detail?id=${trx.id}`);
  return lines.join('\n');
}

// Tautan ke dashboard hanya bila alamatnya publik (bukan localhost).
function dashboardLink(config) {
  const base = String(config?.dashboardUrl ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return '';
  try {
    const host = new URL(base).hostname;
    return ['localhost', '127.0.0.1', '::1'].includes(host) ? '' : base;
  } catch {
    return '';
  }
}

export function createWhatsAppService({ db, settings, gowa, log, config }) {
  let running = false;

  const kick = () => setImmediate(() => processDue().catch((err) => log?.error({ err }, 'whatsapp worker error')));

  async function enqueue(dbx, kind, recipients, message, { transactionId = null, alertId = null } = {}) {
    let n = 0;
    for (const recipient of recipients) {
      const r = await dbx.query(
        `INSERT INTO whatsapp_messages (kind, recipient, message, transaction_id, alert_id, max_attempts)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [kind, recipient, message, transactionId, alertId, MAX_ATTEMPTS],
      );
      n += r.rowCount ?? 0;
    }
    return n;
  }

  /**
   * Dibaca SEBELUM transaksi DB penerimaan notifikasi (pengaturan dibaca lewat koneksi lain).
   * null = notifikasi transaksi tidak aktif.
   */
  async function prepareTransaction() {
    const s = await settings.all();
    const recipients = s['whatsapp.transaction_recipients'] ?? [];
    if (!s['whatsapp.transactions_enabled'] || !recipients.length) return null;
    return { recipients, tz: s['general.timezone'], business: s['general.business_name'], linkBase: dashboardLink(config) };
  }

  /** Di dalam transaksi DB yang sama dengan INSERT incoming_transactions (atomik). */
  async function enqueueTransaction(tx, ctx, trx) {
    if (!ctx) return 0;
    return enqueue(tx, 'transaction', ctx.recipients, transactionMessage(trx, ctx), { transactionId: trx.id });
  }

  /** Alert perangkat; true bila pesan masuk antrean. */
  async function notifyAlert(text, alertId = null) {
    const s = await settings.all();
    const recipients = s['whatsapp.alert_recipients'] ?? [];
    if (!s['whatsapp.alerts_enabled'] || !recipients.length) return false;
    const n = await enqueue(db, 'alert', recipients, text, { alertId });
    if (n) kick();
    return n > 0;
  }

  async function processDue(limit = 20) {
    if (running) return 0;
    running = true;
    try {
      await db.query(
        `UPDATE whatsapp_messages SET status = 'FAILED', last_error = 'interrupted', updated_at = now()
         WHERE status = 'SENDING' AND updated_at < now() - make_interval(mins => $1)`,
        [STUCK_MINUTES],
      );
      const due = await db.tx((tx) => tx.many(
        `UPDATE whatsapp_messages SET status = 'SENDING', updated_at = now()
         WHERE id IN (
           SELECT id FROM whatsapp_messages
           WHERE status IN ('PENDING','FAILED') AND next_attempt_at <= now()
           ORDER BY next_attempt_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [limit],
      ));
      due.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      for (let i = 0; i < due.length; i++) {
        if (i) await new Promise((r) => setTimeout(r, SEND_GAP_MS));
        await attempt(due[i]);
      }
      return due.length;
    } finally {
      running = false;
    }
  }

  async function attempt(m) {
    const attempts = m.attempts + 1;
    try {
      const messageId = await gowa.sendText(m.recipient, m.message);
      await db.query(
        `UPDATE whatsapp_messages SET status = 'SENT', attempts = $2, sent_at = now(), last_attempt_at = now(),
           last_error = NULL, gowa_message_id = $3, updated_at = now() WHERE id = $1`,
        [m.id, attempts, messageId],
      );
      return true;
    } catch (err) {
      const dead = attempts >= m.max_attempts;
      const delay = BACKOFF_SECONDS[Math.min(attempts - 1, BACKOFF_SECONDS.length - 1)];
      await db.query(
        `UPDATE whatsapp_messages SET status = $2, attempts = $3, last_attempt_at = now(), last_error = $4,
           next_attempt_at = now() + make_interval(secs => $5), updated_at = now() WHERE id = $1`,
        [m.id, dead ? 'DEAD' : 'FAILED', attempts, truncate(err.message, 500), delay],
      );
      log?.warn({ id: m.id, kind: m.kind, attempts, error: err.message }, 'whatsapp gagal');
      return false;
    }
  }

  async function list(q, { pageSize, offset }) {
    const where = [];
    const params = [];
    if (q.status) { params.push(String(q.status).toUpperCase().split(',')); where.push(`m.status = ANY($${params.length}::text[])`); }
    if (q.kind) { params.push(String(q.kind).split(',')); where.push(`m.kind = ANY($${params.length}::text[])`); }
    if (q.transaction_id) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(q.transaction_id))) throw badRequest('transaction_id tidak valid');
      params.push(q.transaction_id);
      where.push(`m.transaction_id = $${params.length}`);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await db.one(`SELECT count(*)::int AS n FROM whatsapp_messages m ${w}`, params)).n;
    const rows = await db.many(
      `SELECT m.*, t.transaction_code FROM whatsapp_messages m LEFT JOIN incoming_transactions t ON t.id = m.transaction_id
       ${w} ORDER BY m.created_at DESC, m.recipient LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    return { rows, total };
  }

  async function retry(id) {
    const row = await db.one(
      `UPDATE whatsapp_messages SET status = 'PENDING', next_attempt_at = now(), max_attempts = GREATEST(max_attempts, attempts + 1), updated_at = now()
       WHERE id = $1 AND status IN ('FAILED','DEAD','PENDING') RETURNING id, recipient, kind`,
      [id],
    );
    if (!row) throw notFound('Pesan tidak ditemukan atau sudah terkirim');
    kick();
    return row;
  }

  /** Kirim pesan uji langsung (tanpa antrean) ke nomor tertentu atau ke semua nomor tujuan yang tersimpan. */
  async function sendTest(to) {
    if (!(await gowa.configured())) throw badRequest('Koneksi GOWA belum diatur');
    let recipients;
    if (to != null && String(to).trim() !== '') {
      const { valid, invalid } = parseWaRecipients(to);
      if (invalid.length) throw badRequest(`Nomor tidak valid: ${invalid.slice(0, 3).join(', ')}`);
      recipients = valid;
    } else {
      const s = await settings.all();
      recipients = [...new Set([...(s['whatsapp.transaction_recipients'] ?? []), ...(s['whatsapp.alert_recipients'] ?? [])])];
    }
    if (!recipients.length) throw badRequest('Belum ada nomor tujuan. Isi nomor tujuan atau ketik nomor untuk tes.');
    if (recipients.length > 20) throw badRequest('Maksimal 20 nomor per tes');

    const s = await settings.all();
    const message = `✅ Tes notifikasi WhatsApp dari ${s['general.business_name'] || 'Bank Transfer Monitoring'}\n${formatWaTime(new Date(), s['general.timezone'])}`;
    const results = [];
    for (let i = 0; i < recipients.length; i++) {
      if (i) await new Promise((r) => setTimeout(r, SEND_GAP_MS));
      const recipient = recipients[i];
      let r;
      try {
        r = { recipient, ok: true, message_id: await gowa.sendText(recipient, message), error: null };
      } catch (err) {
        r = { recipient, ok: false, message_id: null, error: err.message };
      }
      await db.query(
        `INSERT INTO whatsapp_messages (kind, recipient, message, status, attempts, max_attempts, last_attempt_at, sent_at, last_error, gowa_message_id)
         VALUES ('test', $1, $2, $3, 1, 1, now(), CASE WHEN $4 THEN now() END, $5, $6)`,
        [recipient, message, r.ok ? 'SENT' : 'DEAD', r.ok, truncate(r.error, 500), r.message_id],
      );
      results.push(r);
    }
    return { ok: results.every((r) => r.ok), results };
  }

  return { prepareTransaction, enqueueTransaction, notifyAlert, processDue, list, retry, sendTest, kick };
}
