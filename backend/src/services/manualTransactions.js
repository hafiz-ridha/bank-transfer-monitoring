// Transfer masuk yang DIINPUT MANUAL oleh admin (notifikasi bank tidak terbaca HP) dan notifikasi HP
// yang datang TERLAMBAT untuk transfer yang sudah diinput manual. Tujuannya satu: uang yang sama tidak
// pernah tercatat dua kali (saldo dobel atau dicocokkan ke dua order).
import { badRequest, conflict, nameSimilarity, notFound, toDate, truncate } from '../lib/util.js';
import { audit, userActor } from './audit.js';

const HOUR = 3_600_000;
/** Saat admin menginput: peringatkan bila ada transaksi rekening & nominal sama sedekat ini. */
export const SIMILAR_WINDOW_HOURS = 6;
/** Notifikasi terlambat dicocokkan ke transaksi manual sejauh ini (mis. HP mati semalaman). */
export const LATE_WINDOW_HOURS = 24;
/** Bila nama / no. referensi tak bisa dibandingkan, hanya selisih waktu sekecil ini yang dianggap "mungkin sama". */
export const WEAK_WINDOW_HOURS = 3;

const normRef = (s) => String(s ?? '').trim().toUpperCase() || null;
const isUsed = (t) => !!t.matched_order_id || ['MATCHED', 'MANUAL_VERIFIED'].includes(t.match_status);

/**
 * Notifikasi transfer masuk vs transaksi manual yang belum dikonfirmasi (rekening & nominal sudah sama).
 * Fungsi murni. Hasil:
 *  - attach: transaksi manual yang PASTI sama — notifikasinya ditempelkan, tidak dibuat transaksi baru.
 *    Pasti = no. referensi sama, atau nama pengirim mirip (≥ ambang) dalam LATE_WINDOW_HOURS.
 *  - hold: transaksi manual yang MUNGKIN sama (nama / no. referensi tak bisa dibandingkan, selisih waktu
 *    ≤ WEAK_WINDOW_HOURS) — transaksi baru tetap dibuat tapi ditahan sampai admin memutuskan.
 * No. referensi berbeda atau nama yang jelas berbeda berarti transfer lain: bukan keduanya.
 */
export function pickManualTwin(candidates, notif, threshold = 0.6) {
  const at = toDate(notif.at)?.getTime();
  if (!Number.isFinite(at)) return { attach: null, hold: null };
  const ref = normRef(notif.reference_number);
  const strong = [];
  const weak = [];
  for (const c of candidates) {
    const t = toDate(c.at)?.getTime();
    if (!Number.isFinite(t)) continue;
    const dt = Math.abs(t - at) / HOUR;
    if (dt > LATE_WINDOW_HOURS) continue;
    const cref = normRef(c.reference_number);
    if (ref && cref) {
      if (ref === cref) strong.push({ c, dt, rank: 2 });
      continue;
    }
    if (c.sender_name && notif.sender_name) {
      if (nameSimilarity(c.sender_name, notif.sender_name) >= threshold) strong.push({ c, dt, rank: 1 });
      continue;
    }
    if (dt <= WEAK_WINDOW_HOURS) weak.push({ c, dt, rank: 0 });
  }
  const best = (xs) => xs.sort((a, b) => b.rank - a.rank || a.dt - b.dt)[0]?.c ?? null;
  const attach = best(strong);
  return { attach, hold: attach ? null : best(weak) };
}

/**
 * Dipanggil di dalam transaksi DB penerimaan notifikasi, SEBELUM transaksi baru dibuat.
 * Mengunci transaksi manual kandidat (FOR UPDATE) supaya dua notifikasi tidak menempel ke yang sama.
 */
export async function findManualTwin(tx, { sourceId, bankCode, amount, senderName, reference, at, threshold }) {
  const ref = String(reference ?? '').trim() || null;
  if (ref) {
    const same = await tx.one(
      `SELECT id, transaction_code, entry_source, notification_event_id, amount FROM incoming_transactions
       WHERE bank_code = $1 AND reference_number = $2 FOR UPDATE`,
      [bankCode, ref],
    );
    // No. referensi sudah tercatat: transaksi manual (nominal sama) yang belum dikonfirmasi -> tempelkan;
    // selain itu biarkan jalur duplikat nomor referensi yang biasa (nominal beda = salah input, admin cek).
    if (same) {
      const ok = same.entry_source === 'MANUAL' && !same.notification_event_id && Number(same.amount) === Number(amount);
      return ok ? { attach: same, hold: null } : { attach: null, hold: null };
    }
  }
  const rows = await tx.many(
    `SELECT id, transaction_code, sender_name, reference_number, COALESCE(transaction_time, received_time) AS at
     FROM incoming_transactions
     WHERE entry_source = 'MANUAL' AND notification_event_id IS NULL AND bank_source_id = $1 AND amount = $2
       AND COALESCE(transaction_time, received_time)
           BETWEEN $3::timestamptz - interval '${LATE_WINDOW_HOURS} hours' AND $3::timestamptz + interval '${LATE_WINDOW_HOURS} hours'
     ORDER BY COALESCE(transaction_time, received_time)
     FOR UPDATE`,
    [sourceId, amount, at],
  );
  if (!rows.length) return { attach: null, hold: null };
  return pickManualTwin(rows, { at, sender_name: senderName, reference_number: ref }, threshold);
}

/** Tempelkan notifikasi HP ke transaksi manual: transaksinya kini terkonfirmasi, data yang kosong dilengkapi. */
export async function confirmManual(tx, manualId, { notificationId, deviceId = null, reference = null, recipientAccount = null, parserVersion = null }) {
  const row = await tx.one(
    `UPDATE incoming_transactions SET notification_event_id = $2, device_id = COALESCE(device_id, $3), confirmed_at = now(),
       reference_number = COALESCE(reference_number, $4), recipient_account = COALESCE(recipient_account, $5),
       parser_version = COALESCE(parser_version, $6), updated_at = now()
     WHERE id = $1 RETURNING id, transaction_code`,
    [manualId, notificationId, deviceId, reference, recipientAccount, parserVersion],
  );
  await tx.query('UPDATE notification_events SET transaction_id = $2 WHERE id = $1', [notificationId, manualId]);
  return row;
}

export function createManualTransactionService({ db, whatsapp, log, onNewTransaction }) {
  /** Transaksi rekening & nominal sama di sekitar waktu itu (dari HP maupun manual). */
  function similar(dbx, { sourceId, amount, at }) {
    return dbx.many(
      `SELECT t.id, t.transaction_code, t.sender_name, t.amount, t.reference_number, t.entry_source, t.match_status,
              COALESCE(t.transaction_time, t.received_time) AS at
       FROM incoming_transactions t
       WHERE t.bank_source_id = $1 AND t.amount = $2
         AND COALESCE(t.transaction_time, t.received_time)
             BETWEEN $3::timestamptz - interval '${SIMILAR_WINDOW_HOURS} hours' AND $3::timestamptz + interval '${SIMILAR_WINDOW_HOURS} hours'
       ORDER BY abs(extract(epoch FROM COALESCE(t.transaction_time, t.received_time) - $3::timestamptz))
       LIMIT 10`,
      [sourceId, amount, at],
    );
  }

  /**
   * Input manual. Ditolak bila no. referensi sudah tercatat; bila ada transaksi mirip (rekening & nominal
   * sama, ±SIMILAR_WINDOW_HOURS) ditolak 409 POSSIBLE_DUPLICATE kecuali `confirm_duplicate`.
   * Setelah tersimpan berjalan seperti transaksi dari HP: pencocokan otomatis, API POS, WhatsApp, saldo.
   */
  async function create(input, user, req) {
    const at = toDate(input.transaction_time);
    if (!at || Number.isNaN(at.getTime())) throw badRequest('Waktu transfer tidak valid');
    if (at.getTime() > Date.now() + 5 * 60_000) throw badRequest('Waktu transfer tidak boleh di masa depan');
    const sender = String(input.sender_name ?? '').trim();
    if (sender.length < 2) throw badRequest('Nama pengirim wajib diisi (lihat mutasi rekening)');
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 5) throw badRequest('Alasan input manual wajib diisi (min. 5 karakter)');
    const ref = String(input.reference_number ?? '').trim() || null;
    // Pengaturan WhatsApp dibaca sebelum transaksi DB (lewat koneksi lain), sama seperti penerimaan notifikasi.
    const waCtx = whatsapp ? await whatsapp.prepareTransaction().catch((err) => {
      log?.warn({ err: err.message }, 'pengaturan whatsapp gagal dibaca');
      return null;
    }) : null;

    const trx = await db.tx(async (tx) => {
      const source = await tx.one('SELECT id, bank_code, account_alias FROM bank_sources WHERE id = $1', [input.bank_source_id]);
      if (!source) throw badRequest('Rekening tujuan tidak ditemukan');
      if (ref) {
        const same = await tx.one('SELECT transaction_code FROM incoming_transactions WHERE bank_code = $1 AND reference_number = $2', [source.bank_code, ref]);
        if (same) {
          throw conflict(`No. referensi ${ref} sudah tercatat di ${same.transaction_code}`, { code: 'REFERENCE_EXISTS', transaction_code: same.transaction_code });
        }
      }
      if (!input.confirm_duplicate) {
        const sim = await similar(tx, { sourceId: source.id, amount: input.amount, at });
        if (sim.length) {
          throw conflict('Sudah ada transaksi dengan rekening & nominal sama di sekitar waktu itu. Pastikan bukan transfer yang sama.', {
            code: 'POSSIBLE_DUPLICATE', similar: sim,
          });
        }
      }
      const row = await tx.one(
        `INSERT INTO incoming_transactions (entry_source, created_by, manual_reason, bank_source_id, bank_code, account_alias, sender_name,
           amount, transaction_time, received_time, reference_number, notification_type)
         VALUES ('MANUAL', $1, $2, $3, $4, $5, $6, $7, $8, $8, $9, 'INCOMING_TRANSFER')
         RETURNING id, transaction_code, amount, sender_name, bank_code, account_alias, transaction_time, received_time, reference_number, entry_source`,
        [user.id, truncate(reason, 500), source.id, source.bank_code, source.account_alias, truncate(sender, 200), input.amount, at, ref],
      );
      await audit(tx, {
        actor: userActor(user),
        action: 'transaction.manual_create',
        entityType: 'transaction',
        entityId: row.id,
        after: {
          transaction_code: row.transaction_code, amount: Number(row.amount), sender_name: row.sender_name, bank_code: row.bank_code,
          account_alias: row.account_alias, transaction_time: row.transaction_time, reference_number: row.reference_number,
          similar_confirmed: !!input.confirm_duplicate,
        },
        note: reason,
        req,
      });
      const waQueued = waCtx ? await whatsapp.enqueueTransaction(tx, waCtx, row) : 0;
      return { ...row, waQueued };
    });
    setImmediate(() => onNewTransaction?.(trx.id));
    if (trx.waQueued) whatsapp.kick();
    return { id: trx.id, transaction_code: trx.transaction_code };
  }

  /**
   * Hapus input manual yang SALAH (salah ketik, ternyata sudah tercatat dari HP). Hanya bila belum
   * dikonfirmasi notifikasi HP dan belum tertaut order. Transaksi dari HP yang ditahan karena mirip
   * dengan input ini dilepas lalu dicocokkan seperti biasa.
   */
  async function remove(id, user, reason, req) {
    const note = String(reason ?? '').trim();
    if (note.length < 5) throw badRequest('Alasan penghapusan wajib diisi (min. 5 karakter)');
    const out = await db.tx(async (tx) => {
      const t = await tx.one('SELECT * FROM incoming_transactions WHERE id = $1 FOR UPDATE', [id]);
      if (!t) throw notFound('Transaksi tidak ditemukan');
      if (t.entry_source !== 'MANUAL') throw badRequest('Hanya transaksi input manual yang bisa dihapus. Transaksi dari notifikasi HP cukup diabaikan.');
      if (t.notification_event_id) throw conflict('Transaksi ini sudah dikonfirmasi notifikasi HP (transfernya nyata), jadi tidak bisa dihapus.');
      if (isUsed(t)) throw conflict('Transaksi sudah tertaut ke order. Lepas tautannya dulu.', { code: 'TRANSACTION_ALREADY_USED' });
      const held = await tx.many(
        `UPDATE incoming_transactions SET possible_duplicate_of = NULL, match_status = 'PENDING', match_reason = NULL, updated_at = now()
         WHERE possible_duplicate_of = $1 RETURNING id`,
        [id],
      );
      await tx.query('DELETE FROM incoming_transactions WHERE id = $1', [id]);
      const before = {
        transaction_code: t.transaction_code, amount: Number(t.amount), sender_name: t.sender_name, bank_code: t.bank_code,
        account_alias: t.account_alias, transaction_time: t.transaction_time, reference_number: t.reference_number,
        manual_reason: t.manual_reason, match_status: t.match_status,
      };
      await audit(tx, { actor: userActor(user), action: 'transaction.manual_delete', entityType: 'transaction', entityId: id, before, note, req });
      return { transaction_code: t.transaction_code, released: held.map((h) => h.id) };
    });
    for (const rid of out.released) setImmediate(() => onNewTransaction?.(rid));
    return { deleted: true, transaction_code: out.transaction_code, released: out.released.length };
  }

  /** Transaksi dari HP yang ditahan ternyata SAMA dengan transaksi manual: notifikasinya dipindah, duplikatnya dihapus. */
  async function mergeDuplicate(id, user, note, req) {
    const out = await db.tx(async (tx) => {
      const d = await tx.one('SELECT * FROM incoming_transactions WHERE id = $1 FOR UPDATE', [id]);
      if (!d) throw notFound('Transaksi tidak ditemukan');
      if (!d.possible_duplicate_of) throw conflict('Transaksi ini tidak sedang ditahan sebagai kemungkinan duplikat');
      if (!d.notification_event_id) throw conflict('Transaksi ini tidak berasal dari notifikasi HP');
      if (isUsed(d)) throw conflict('Transaksi sudah tertaut ke order. Lepas tautannya dulu.', { code: 'TRANSACTION_ALREADY_USED' });
      const m = await tx.one('SELECT * FROM incoming_transactions WHERE id = $1 FOR UPDATE', [d.possible_duplicate_of]);
      if (!m || m.entry_source !== 'MANUAL' || m.notification_event_id) {
        throw conflict('Transaksi input manual pasangannya sudah tidak menunggu konfirmasi notifikasi');
      }
      // Hapus duplikat lebih dulu: no. referensi & notifikasinya bebas untuk transaksi manual.
      await tx.query('DELETE FROM incoming_transactions WHERE id = $1', [d.id]);
      // Transaksi manual sempat ambigu karena "pesaing" yang ternyata duplikatnya sendiri: cocokkan ulang.
      let rematch = ['PENDING', 'UNMATCHED'].includes(m.match_status) && !m.matched_order_id;
      if (m.match_status === 'AMBIGUOUS' && m.match_reason === 'competing_transactions') {
        await tx.query(`UPDATE incoming_transactions SET match_status = 'PENDING', match_reason = NULL, updated_at = now() WHERE id = $1`, [m.id]);
        rematch = true;
      }
      const row = await confirmManual(tx, m.id, {
        notificationId: d.notification_event_id, deviceId: d.device_id, reference: d.reference_number,
        recipientAccount: d.recipient_account, parserVersion: d.parser_version,
      });
      await audit(tx, {
        actor: userActor(user),
        action: 'transaction.duplicate_merge',
        entityType: 'transaction',
        entityId: m.id,
        after: { removed_transaction_code: d.transaction_code, sender_name: d.sender_name, reference_number: d.reference_number },
        note: note ?? null,
        req,
      });
      return { merged_into: m.id, transaction_code: row.transaction_code, removed_transaction_code: d.transaction_code, rematch };
    });
    const { rematch, ...result } = out;
    if (rematch) setImmediate(() => onNewTransaction?.(result.merged_into));
    return result;
  }

  /** Transaksi dari HP yang ditahan ternyata transfer LAIN: lepas tahanan lalu cocokkan seperti biasa. */
  async function releaseDuplicate(id, user, note, req) {
    const out = await db.tx(async (tx) => {
      const d = await tx.one('SELECT id, transaction_code, possible_duplicate_of FROM incoming_transactions WHERE id = $1 FOR UPDATE', [id]);
      if (!d) throw notFound('Transaksi tidak ditemukan');
      if (!d.possible_duplicate_of) throw conflict('Transaksi ini tidak sedang ditahan sebagai kemungkinan duplikat');
      const twin = await tx.one('SELECT transaction_code FROM incoming_transactions WHERE id = $1', [d.possible_duplicate_of]);
      await tx.query(
        `UPDATE incoming_transactions SET possible_duplicate_of = NULL, match_status = 'PENDING', match_reason = NULL, updated_at = now() WHERE id = $1`,
        [id],
      );
      await audit(tx, {
        actor: userActor(user),
        action: 'transaction.duplicate_release',
        entityType: 'transaction',
        entityId: id,
        after: { not_same_as: twin?.transaction_code ?? null },
        note: note ?? null,
        req,
      });
      return { id, transaction_code: d.transaction_code };
    });
    setImmediate(() => onNewTransaction?.(id));
    return out;
  }

  return { similar, create, remove, mergeDuplicate, releaseDuplicate };
}
