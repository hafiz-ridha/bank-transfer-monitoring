// Saldo per rekening, penarikan manual, rekonsiliasi saldo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

let h;
let device;
let bca;
let bri;
let op;
before(async () => {
  h = await setup();
  bca = (await h.createBankSource()).body;
  bri = (await h.createBankSource({ bank_code: 'BRI', bank_name: 'Bank Rakyat Indonesia', package_name: 'id.co.bri.brimo', account_alias: 'BRI Ops', account_identifier: '9876' })).body;
  device = await h.registerDevice();
  const u = await h.call('POST', '/api/v1/users', { headers: h.admin, body: { email: 'op-saldo@test.local', role: 'operator' } });
  assert.equal(u.status, 201);
  op = { authorization: 'Bearer dev:op-saldo@test.local' };
});
after(async () => h.close());

const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const jakartaDay = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
const today = () => jakartaDay(new Date().toISOString());

async function incoming({ amount, ref, receivedAt, pkg = 'com.bca', bank = 'BCA' }) {
  const n = await h.call('POST', '/api/v1/notifications', {
    headers: device.headers(),
    body: h.notification({ package_name: pkg, received_at: receivedAt, parsed: { bank_code: bank, amount, reference_number: ref } }),
  });
  assert.equal(n.status, 201, JSON.stringify(n.body));
  assert.ok(n.body.transaction_id, JSON.stringify(n.body));
  return n.body.transaction_id;
}

const balances = async () => (await h.call('GET', '/api/v1/balances', { headers: op })).body;
const account = async (id) => (await balances()).data.find((a) => a.id === id);

test('saldo, penarikan, mutasi, rekonsiliasi, pembatalan', async () => {
  const t1 = ago(30);
  const t2 = ago(20);
  await incoming({ amount: 500000, ref: 'SALDO-1', receivedAt: t1 });
  await incoming({ amount: 250000, ref: 'SALDO-2', receivedAt: t2 });
  await incoming({ amount: 100000, ref: 'SALDO-3', receivedAt: ago(10), pkg: 'id.co.bri.brimo', bank: 'BRI' });

  // --- saldo per rekening
  const b0 = await balances();
  const a0 = b0.data.find((a) => a.id === bca.id);
  assert.equal(a0.balance, 750000);
  assert.equal(a0.incoming_total, 750000);
  assert.equal(a0.incoming_count, 2);
  assert.equal(a0.incoming_today, [[t1, 500000], [t2, 250000]].filter(([t]) => jakartaDay(t) === today()).reduce((s, [, v]) => s + v, 0));
  assert.equal(a0.last_reconciliation, null);
  assert.equal(b0.data.find((a) => a.id === bri.id).balance, 100000);
  assert.equal(b0.totals.balance, 850000);
  assert.equal(b0.totals.unreconciled, 2);
  assert.equal(b0.unassigned.count, 0);
  assert.equal((await h.call('GET', '/api/v1/balances')).status, 401);

  // --- penarikan (operator boleh mencatat)
  const wd = await h.call('POST', '/api/v1/withdrawals', {
    headers: op, body: { bank_source_id: bca.id, amount: 200000, occurred_at: ago(5), category: 'Tarik tunai', description: 'Setor ke kas toko', note: 'oleh kasir' },
  });
  assert.equal(wd.status, 201, JSON.stringify(wd.body));
  assert.match(wd.body.withdrawal.entry_code, /^WD-\d{6}$/);
  assert.equal(wd.body.withdrawal.amount, 200000);
  assert.equal(wd.body.balance, 550000);
  assert.equal((await account(bca.id)).withdrawal_total, 200000);

  const bad = (body) => h.call('POST', '/api/v1/withdrawals', { headers: op, body: { bank_source_id: bca.id, amount: 1000, ...body } });
  assert.equal((await bad({ amount: 0 })).status, 400);
  assert.equal((await bad({ amount: 10.5 })).status, 400);
  assert.equal((await bad({ occurred_at: new Date(Date.now() + 3600_000).toISOString() })).status, 400);
  assert.equal((await bad({ bank_source_id: '00000000-0000-4000-8000-000000000000' })).status, 404);
  assert.equal((await bad({ bank_source_id: 'bukan-uuid' })).status, 400);

  const list = await h.call('GET', `/api/v1/withdrawals?bank_source_id=${bca.id}`, { headers: op });
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].amount, 200000);
  assert.equal(list.body.data[0].category, 'Tarik tunai');
  assert.equal(list.body.data[0].created_by_email, 'op-saldo@test.local');
  assert.equal(list.body.totals.amount, 200000);

  // --- mutasi dengan saldo berjalan
  const ledger = await h.call('GET', `/api/v1/balances/${bca.id}/ledger`, { headers: op });
  assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
  assert.deepEqual(ledger.body.data.map((r) => [r.kind, r.amount, r.balance_after]), [
    ['WITHDRAWAL', -200000, 550000],
    ['IN', 250000, 750000],
    ['IN', 500000, 500000],
  ]);
  assert.equal(ledger.body.totals.incoming, 750000);
  assert.equal(ledger.body.totals.withdrawals, 200000);
  assert.equal(ledger.body.totals.opening_balance, 0);
  assert.equal(ledger.body.totals.closing_balance, 550000);
  const onlyIn = await h.call('GET', `/api/v1/balances/${bca.id}/ledger?kind=IN`, { headers: op });
  assert.equal(onlyIn.body.data.length, 2);
  const tomorrow = jakartaDay(new Date(Date.now() + 86400_000).toISOString());
  const future = await h.call('GET', `/api/v1/balances/${bca.id}/ledger?date_from=${tomorrow}`, { headers: op });
  assert.equal(future.body.data.length, 0);
  assert.equal(future.body.totals.opening_balance, 550000);
  assert.equal(future.body.totals.closing_balance, 550000);

  // Saldo pada waktu tertentu (sebelum transfer kedua).
  const at = await h.call('GET', `/api/v1/balances/${bca.id}/at?time=${encodeURIComponent(ago(25))}`, { headers: op });
  assert.equal(at.body.balance, 500000);

  // --- rekonsiliasi: selisih dibukukan sebagai penyesuaian
  const rec = await h.call('POST', '/api/v1/reconciliations', { headers: op, body: { bank_source_id: bca.id, actual_balance: 600000, note: 'cek m-banking' } });
  assert.equal(rec.status, 201, JSON.stringify(rec.body));
  assert.equal(rec.body.reconciliation.system_balance, 550000);
  assert.equal(rec.body.reconciliation.difference, 50000);
  assert.equal(rec.body.reconciliation.adjusted, true);
  assert.match(rec.body.adjustment.entry_code, /^ADJ-\d{6}$/);
  assert.equal(rec.body.balance, 600000);
  const a1 = await account(bca.id);
  assert.equal(a1.balance, 600000);
  assert.equal(a1.adjustment_total, 50000);
  assert.equal(a1.last_reconciliation.difference, 50000);

  // Tanpa penyesuaian: saldo sistem tetap, selisih hanya dicatat.
  const recBri = await h.call('POST', '/api/v1/reconciliations', { headers: h.admin, body: { bank_source_id: bri.id, actual_balance: 90000, adjust: false } });
  assert.equal(recBri.status, 201);
  assert.equal(recBri.body.reconciliation.difference, -10000);
  assert.equal(recBri.body.reconciliation.adjusted, false);
  assert.equal(recBri.body.adjustment, null);
  assert.equal(recBri.body.balance, 100000);
  assert.equal((await balances()).totals.unreconciled, 0);
  assert.equal((await h.call('POST', '/api/v1/reconciliations', { headers: op, body: { bank_source_id: bri.id, actual_balance: -1 } })).status, 400);

  const recs = await h.call('GET', `/api/v1/reconciliations?bank_source_id=${bca.id}`, { headers: op });
  assert.equal(recs.body.data.length, 1);
  assert.equal(recs.body.data[0].adjustment_code, rec.body.adjustment.entry_code);

  // --- pembatalan (admin saja), entri tetap tercatat
  const wdId = wd.body.withdrawal.id;
  assert.equal((await h.call('POST', `/api/v1/balance-entries/${wdId}/void`, { headers: op, body: { reason: 'salah input' } })).status, 403);
  assert.equal((await h.call('POST', `/api/v1/balance-entries/${wdId}/void`, { headers: h.admin, body: {} })).status, 400);
  const v = await h.call('POST', `/api/v1/balance-entries/${wdId}/void`, { headers: h.admin, body: { reason: 'salah input' } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.ok(v.body.voided_at);
  assert.equal((await h.call('POST', `/api/v1/balance-entries/${wdId}/void`, { headers: h.admin, body: { reason: 'lagi' } })).status, 409);
  assert.equal((await account(bca.id)).balance, 800000);
  assert.equal((await h.call('GET', `/api/v1/withdrawals?bank_source_id=${bca.id}`, { headers: op })).body.data.length, 0);
  const all = await h.call('GET', `/api/v1/withdrawals?bank_source_id=${bca.id}&status=all`, { headers: op });
  assert.equal(all.body.data[0].void_reason, 'salah input');
  assert.equal(all.body.totals.amount, 0);

  const adj = await h.call('POST', `/api/v1/balance-entries/${rec.body.adjustment.id}/void`, { headers: h.admin, body: { reason: 'rekonsiliasi ulang' } });
  assert.equal(adj.status, 200);
  assert.equal((await account(bca.id)).balance, 750000);
  assert.equal((await h.call('GET', `/api/v1/reconciliations?bank_source_id=${bca.id}`, { headers: op })).body.data[0].adjusted, false);

  const actions = (await h.db.many(`SELECT action FROM audit_logs WHERE entity_type IN ('balance_entry','bank_source') ORDER BY created_at`)).map((r) => r.action);
  for (const a of ['withdrawal.create', 'reconciliation.create', 'withdrawal.void', 'adjustment.void']) assert.ok(actions.includes(a), a);
});
