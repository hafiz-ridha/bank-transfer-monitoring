// Saldo per rekening (bank_sources), penarikan manual, dan rekonsiliasi saldo.
// Saldo sistem = transfer masuk (incoming_transactions, waktu = received_time)
//              + entri buku yang tidak dibatalkan (balance_entries: WITHDRAWAL negatif, ADJUSTMENT +/-).
import { badRequest, conflict, notFound } from '../lib/util.js';
import { audit, userActor } from './audit.js';

const FUTURE_TOLERANCE_MS = 5 * 60_000;

/** Klausa rentang tanggal (YYYY-MM-DD, zona waktu operasional) untuk kolom waktu `col`. */
function dateRange(col, q, tz, p) {
  const where = [];
  if (q.date_from) where.push(`${col} >= (${p(q.date_from)}::date)::timestamp AT TIME ZONE ${p(tz)}`);
  if (q.date_to) where.push(`${col} < ((${p(q.date_to)}::date) + 1)::timestamp AT TIME ZONE ${p(tz)}`);
  return where;
}

function paramBuilder(initial = []) {
  const params = [...initial];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  return { params, p };
}

function notInFuture(iso, label) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw badRequest(`${label} tidak valid`);
  if (t.getTime() > Date.now() + FUTURE_TOLERANCE_MS) throw badRequest(`${label} tidak boleh di masa depan`);
  return t.toISOString();
}

const accountSelect = (whereSql) => `
  WITH bounds AS (SELECT (date_trunc('day', now() AT TIME ZONE $1)) AT TIME ZONE $1 AS start),
  inc AS (
    SELECT t.bank_source_id, sum(t.amount)::bigint AS total, count(*) AS n, max(t.received_time) AS last_at,
           COALESCE(sum(t.amount) FILTER (WHERE t.received_time >= (SELECT start FROM bounds)), 0)::bigint AS today
    FROM incoming_transactions t WHERE t.bank_source_id IS NOT NULL GROUP BY t.bank_source_id
  ),
  ent AS (
    SELECT e.bank_source_id,
           COALESCE(-sum(e.amount) FILTER (WHERE e.entry_type = 'WITHDRAWAL'), 0)::bigint AS withdrawals,
           COALESCE(-sum(e.amount) FILTER (WHERE e.entry_type = 'WITHDRAWAL' AND e.occurred_at >= (SELECT start FROM bounds)), 0)::bigint AS withdrawals_today,
           COALESCE(sum(e.amount) FILTER (WHERE e.entry_type = 'ADJUSTMENT'), 0)::bigint AS adjustments,
           max(e.occurred_at) AS last_at
    FROM balance_entries e WHERE e.voided_at IS NULL GROUP BY e.bank_source_id
  )
  SELECT bs.id, bs.bank_code, bs.bank_name, bs.account_alias, bs.account_identifier, bs.account_holder, bs.is_active,
         COALESCE(inc.total, 0)::bigint AS incoming_total, COALESCE(inc.n, 0) AS incoming_count,
         COALESCE(inc.today, 0)::bigint AS incoming_today,
         COALESCE(ent.withdrawals, 0)::bigint AS withdrawal_total, COALESCE(ent.withdrawals_today, 0)::bigint AS withdrawal_today,
         COALESCE(ent.adjustments, 0)::bigint AS adjustment_total,
         (COALESCE(inc.total, 0) - COALESCE(ent.withdrawals, 0) + COALESCE(ent.adjustments, 0))::bigint AS balance,
         GREATEST(inc.last_at, ent.last_at) AS last_activity_at,
         r.id AS r_id, r.as_of AS r_as_of, r.actual_balance AS r_actual, r.system_balance AS r_system,
         r.difference AS r_difference, r.adjusted AS r_adjusted
  FROM bank_sources bs
  LEFT JOIN inc ON inc.bank_source_id = bs.id
  LEFT JOIN ent ON ent.bank_source_id = bs.id
  LEFT JOIN LATERAL (
    SELECT id, as_of, actual_balance, system_balance, difference, adjusted FROM balance_reconciliations
    WHERE bank_source_id = bs.id ORDER BY as_of DESC, created_at DESC LIMIT 1
  ) r ON TRUE
  ${whereSql}
  ORDER BY bs.is_active DESC, bs.bank_code, bs.account_alias`;

function shapeAccount(r) {
  const { r_id, r_as_of, r_actual, r_system, r_difference, r_adjusted, ...rest } = r;
  return {
    ...rest,
    last_reconciliation: r_id
      ? { id: r_id, as_of: r_as_of, actual_balance: r_actual, system_balance: r_system, difference: r_difference, adjusted: r_adjusted }
      : null,
  };
}

/** Semua mutasi satu rekening (masuk + entri buku aktif), untuk dipakai sebagai CTE `entries`. */
const ENTRIES_CTE = `
  entries AS (
    SELECT 'IN'::text AS kind, t.id, t.transaction_code AS ref, t.received_time AS occurred_at, t.amount::bigint AS amount,
           NULL::text AS category, t.sender_name AS description, t.match_status AS status, t.created_at, NULL::text AS created_by_email
    FROM incoming_transactions t WHERE t.bank_source_id = $1
    UNION ALL
    SELECT e.entry_type, e.id, e.entry_code, e.occurred_at, e.amount::bigint, e.category, e.description, NULL::text, e.created_at, u.email
    FROM balance_entries e LEFT JOIN users u ON u.id = e.created_by
    WHERE e.bank_source_id = $1 AND e.voided_at IS NULL
  )`;

export function createBalanceService({ db, settings }) {
  const tz = () => settings.get('general.timezone');

  async function requireSource(id, dbx = db) {
    const bs = await dbx.one('SELECT id, bank_code, account_alias FROM bank_sources WHERE id = $1', [id]);
    if (!bs) throw notFound('Rekening (sumber bank) tidak ditemukan');
    return bs;
  }

  /** Saldo sistem rekening pada waktu `at` (termasuk transaksi/entri tepat pada waktu itu). */
  async function balanceAt(bankSourceId, at, dbx = db) {
    const r = await dbx.one(
      `SELECT (COALESCE((SELECT sum(amount) FROM incoming_transactions WHERE bank_source_id = $1 AND received_time <= $2::timestamptz), 0)
             + COALESCE((SELECT sum(amount) FROM balance_entries WHERE bank_source_id = $1 AND voided_at IS NULL AND occurred_at <= $2::timestamptz), 0))::bigint AS balance`,
      [bankSourceId, at],
    );
    return r.balance;
  }

  return {
    balanceAt,

    /** Saldo semua rekening + total + transfer masuk yang belum terhubung ke rekening mana pun. */
    async list() {
      const rows = (await db.many(accountSelect(''), [await tz()])).map(shapeAccount);
      const sum = (k) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
      const unassigned = await db.one(
        'SELECT count(*) AS count, COALESCE(sum(amount), 0)::bigint AS amount FROM incoming_transactions WHERE bank_source_id IS NULL',
      );
      return {
        data: rows,
        totals: {
          balance: sum('balance'),
          incoming_today: sum('incoming_today'),
          withdrawal_today: sum('withdrawal_today'),
          accounts: rows.length,
          unreconciled: rows.filter((r) => !r.last_reconciliation).length,
        },
        unassigned,
        as_of: new Date().toISOString(),
      };
    },

    async get(id) {
      const row = await db.one(accountSelect('WHERE bs.id = $2'), [await tz(), id]);
      if (!row) throw notFound('Rekening (sumber bank) tidak ditemukan');
      return shapeAccount(row);
    },

    /** Mutasi rekening dengan saldo berjalan (saldo setelah tiap mutasi). */
    async ledger(id, q, { page, pageSize, offset }) {
      await requireSource(id);
      const zone = await tz();
      const { params, p } = paramBuilder([id]);
      const range = dateRange('occurred_at', q, zone, p);
      const kinds = String(q.kind ?? '').split(',').map((s) => s.trim().toUpperCase()).filter((s) => ['IN', 'WITHDRAWAL', 'ADJUSTMENT'].includes(s));
      const filters = [...range];
      if (kinds.length) filters.push(`kind = ANY(${p(kinds)}::text[])`);
      const whereSql = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const rows = await db.many(
        `WITH ${ENTRIES_CTE},
         running AS (SELECT *, sum(amount) OVER (ORDER BY occurred_at, created_at, id) AS balance_after FROM entries)
         SELECT kind, id, ref, occurred_at, amount, category, description, status, created_by_email, balance_after
         FROM running ${whereSql}
         ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      );
      const totals = await db.one(
        `WITH ${ENTRIES_CTE}
         SELECT count(*) AS count,
                COALESCE(sum(amount) FILTER (WHERE kind = 'IN'), 0)::bigint AS incoming,
                COALESCE(-sum(amount) FILTER (WHERE kind = 'WITHDRAWAL'), 0)::bigint AS withdrawals,
                COALESCE(sum(amount) FILTER (WHERE kind = 'ADJUSTMENT'), 0)::bigint AS adjustments
         FROM entries ${whereSql}`,
        params,
      );
      // Saldo awal/akhir periode (tanpa filter jenis mutasi).
      const rp = paramBuilder([id]);
      const before = q.date_from
        ? (await db.one(
          `WITH ${ENTRIES_CTE} SELECT COALESCE(sum(amount), 0)::bigint AS s FROM entries
           WHERE occurred_at < (${rp.p(q.date_from)}::date)::timestamp AT TIME ZONE ${rp.p(zone)}`,
          rp.params,
        )).s
        : 0;
      const cp = paramBuilder([id]);
      const closing = (await db.one(
        `WITH ${ENTRIES_CTE} SELECT COALESCE(sum(amount), 0)::bigint AS s FROM entries
         ${q.date_to ? `WHERE occurred_at < ((${cp.p(q.date_to)}::date) + 1)::timestamp AT TIME ZONE ${cp.p(zone)}` : ''}`,
        cp.params,
      )).s;
      return { rows, total: totals.count, totals: { ...totals, opening_balance: before, closing_balance: closing } };
    },

    async withdrawals(q, { pageSize, offset }) {
      const zone = await tz();
      const { params, p } = paramBuilder();
      const where = [`e.entry_type = 'WITHDRAWAL'`, ...dateRange('e.occurred_at', q, zone, p)];
      if (q.bank_source_id) where.push(`e.bank_source_id = ${p(q.bank_source_id)}`);
      if (q.status === 'voided') where.push('e.voided_at IS NOT NULL');
      else if (q.status !== 'all') where.push('e.voided_at IS NULL');
      const whereSql = `WHERE ${where.join(' AND ')}`;
      const totals = await db.one(
        `SELECT count(*) AS count, COALESCE(-sum(e.amount) FILTER (WHERE e.voided_at IS NULL), 0)::bigint AS amount
         FROM balance_entries e ${whereSql}`,
        params,
      );
      const rows = await db.many(
        `SELECT e.id, e.entry_code, e.bank_source_id, bs.bank_code, bs.account_alias, (-e.amount)::bigint AS amount, e.occurred_at,
                e.category, e.description, e.note, e.created_at, u.email AS created_by_email,
                e.voided_at, vu.email AS voided_by_email, e.void_reason
         FROM balance_entries e JOIN bank_sources bs ON bs.id = e.bank_source_id
         LEFT JOIN users u ON u.id = e.created_by LEFT JOIN users vu ON vu.id = e.voided_by
         ${whereSql} ORDER BY e.occurred_at DESC, e.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      );
      return { rows, total: totals.count, totals: { count: totals.count, amount: totals.amount } };
    },

    async createWithdrawal(body, user, req) {
      const occurredAt = notInFuture(body.occurred_at ?? new Date().toISOString(), 'Waktu penarikan');
      const row = await db.tx(async (tx) => {
        const bs = await requireSource(body.bank_source_id, tx);
        const e = await tx.one(
          `INSERT INTO balance_entries (entry_code, bank_source_id, entry_type, amount, occurred_at, category, description, note, created_by)
           VALUES ('WD-' || lpad(nextval('balance_entry_seq')::text, 6, '0'), $1, 'WITHDRAWAL', $2, $3, $4, $5, $6, $7)
           RETURNING id, entry_code, bank_source_id, (-amount)::bigint AS amount, occurred_at, category, description, note, created_at`,
          [bs.id, -body.amount, occurredAt, body.category ?? null, body.description ?? null, body.note ?? null, user.id],
        );
        await audit(tx, {
          actor: userActor(user), action: 'withdrawal.create', entityType: 'balance_entry', entityId: e.id,
          after: { entry_code: e.entry_code, bank_code: bs.bank_code, account_alias: bs.account_alias, amount: e.amount, occurred_at: e.occurred_at, category: e.category, description: e.description },
          note: body.note ?? null, req,
        });
        return { ...e, bank_code: bs.bank_code, account_alias: bs.account_alias };
      });
      return { withdrawal: row, balance: await balanceAt(row.bank_source_id, new Date().toISOString()) };
    },

    /** Batalkan penarikan / penyesuaian (tidak dihapus; tetap tercatat dengan alasan). */
    async voidEntry(id, reason, user, req) {
      return db.tx(async (tx) => {
        const e = await tx.one('SELECT * FROM balance_entries WHERE id = $1 FOR UPDATE', [id]);
        if (!e) throw notFound('Entri tidak ditemukan');
        if (e.voided_at) throw conflict('Entri sudah dibatalkan sebelumnya', { code: 'ALREADY_VOIDED' });
        const r = await tx.one(
          `UPDATE balance_entries SET voided_at = now(), voided_by = $2, void_reason = $3 WHERE id = $1
           RETURNING id, entry_code, entry_type, bank_source_id, amount, occurred_at, voided_at, void_reason`,
          [id, user.id, reason],
        );
        if (e.reconciliation_id) await tx.query('UPDATE balance_reconciliations SET adjusted = FALSE WHERE id = $1', [e.reconciliation_id]);
        await audit(tx, {
          actor: userActor(user), action: e.entry_type === 'WITHDRAWAL' ? 'withdrawal.void' : 'adjustment.void',
          entityType: 'balance_entry', entityId: id, before: { entry_code: e.entry_code, amount: e.amount, occurred_at: e.occurred_at }, note: reason, req,
        });
        return r;
      });
    },

    async reconciliations(q, { pageSize, offset }) {
      const { params, p } = paramBuilder();
      const where = [];
      if (q.bank_source_id) where.push(`r.bank_source_id = ${p(q.bank_source_id)}`);
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = (await db.one(`SELECT count(*) AS n FROM balance_reconciliations r ${whereSql}`, params)).n;
      const rows = await db.many(
        `SELECT r.id, r.bank_source_id, bs.bank_code, bs.account_alias, r.as_of, r.actual_balance, r.system_balance, r.difference,
                r.adjusted, r.note, r.created_at, u.email AS created_by_email,
                e.id AS adjustment_id, e.entry_code AS adjustment_code, e.voided_at AS adjustment_voided_at
         FROM balance_reconciliations r JOIN bank_sources bs ON bs.id = r.bank_source_id
         LEFT JOIN users u ON u.id = r.created_by
         LEFT JOIN balance_entries e ON e.reconciliation_id = r.id
         ${whereSql} ORDER BY r.as_of DESC, r.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      );
      return { rows, total };
    },

    /**
     * Rekonsiliasi: bandingkan saldo aktual bank dengan saldo sistem per waktu `as_of`.
     * `adjust` (default true): selisih dibukukan sebagai entri ADJUSTMENT sehingga saldo sistem = saldo aktual.
     */
    async reconcile(body, user, req) {
      const asOf = notInFuture(body.as_of ?? new Date().toISOString(), 'Waktu saldo');
      const adjust = body.adjust ?? true;
      const result = await db.tx(async (tx) => {
        const bs = await requireSource(body.bank_source_id, tx);
        const system = await balanceAt(bs.id, asOf, tx);
        const difference = body.actual_balance - system;
        const adjusted = adjust && difference !== 0;
        const rec = await tx.one(
          `INSERT INTO balance_reconciliations (bank_source_id, as_of, actual_balance, system_balance, difference, adjusted, note, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
          [bs.id, asOf, body.actual_balance, system, difference, adjusted, body.note ?? null, user.id],
        );
        let adjustment = null;
        if (adjusted) {
          adjustment = await tx.one(
            `INSERT INTO balance_entries (entry_code, bank_source_id, entry_type, amount, occurred_at, category, description, note, reconciliation_id, created_by)
             VALUES ('ADJ-' || lpad(nextval('balance_entry_seq')::text, 6, '0'), $1, 'ADJUSTMENT', $2, $3, 'Rekonsiliasi', $4, $5, $6, $7)
             RETURNING id, entry_code, amount, occurred_at`,
            [bs.id, difference, asOf, `Penyesuaian rekonsiliasi (saldo bank Rp ${body.actual_balance.toLocaleString('id-ID')})`, body.note ?? null, rec.id, user.id],
          );
        }
        await audit(tx, {
          actor: userActor(user), action: 'reconciliation.create', entityType: 'bank_source', entityId: bs.id,
          after: {
            bank_code: bs.bank_code, account_alias: bs.account_alias, as_of: asOf, actual_balance: body.actual_balance,
            system_balance: system, difference, adjusted, adjustment_code: adjustment?.entry_code ?? null,
          },
          note: body.note ?? null, req,
        });
        return { reconciliation: { ...rec, bank_code: bs.bank_code, account_alias: bs.account_alias }, adjustment };
      });
      return { ...result, balance: await balanceAt(result.reconciliation.bank_source_id, new Date().toISOString()) };
    },
  };
}
