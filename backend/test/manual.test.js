// Input manual transfer masuk (notifikasi bank tidak terbaca HP) + notifikasi terlambat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import { pickManualTwin } from '../src/services/manualTransactions.js';

let h;
let device;
let source;
let pos;
let op;
before(async () => {
  h = await setup();
  source = (await h.createBankSource()).body;
  device = await h.registerDevice();
  pos = await h.createPosKey();
  await h.call('POST', '/api/v1/users', { headers: h.admin, body: { email: 'op-manual@test.local', role: 'operator' } });
  op = { authorization: 'Bearer dev:op-manual@test.local' };
});
after(async () => h.close());

const hoursAgo = (n) => new Date(Date.now() - n * 3_600_000).toISOString();
const manual = (body, headers = h.admin) => h.call('POST', '/api/v1/transactions/manual', {
  headers,
  body: { bank_source_id: source.id, transaction_time: hoursAgo(1), reason: 'Notifikasi tidak masuk ke HP', ...body },
});
const detail = async (id) => (await h.call('GET', `/api/v1/transactions/${id}`, { headers: h.admin })).body;
const notify = (parsed, extra = {}) => h.call('POST', '/api/v1/notifications', { headers: device.headers(), body: h.notification({ parsed, ...extra }) });
const countAmount = async (amount) => (await h.db.one('SELECT count(*)::int AS n FROM incoming_transactions WHERE amount = $1', [amount])).n;

test('pickManualTwin: pasti / mungkin / bukan', () => {
  const at = '2026-12-10T10:00:00Z';
  const c = (o) => ({ id: o.id, transaction_code: o.id, sender_name: o.sender_name ?? null, reference_number: o.ref ?? null, at: o.at ?? at });
  // no. referensi sama -> pasti, walau nama berbeda
  assert.equal(pickManualTwin([c({ id: 'A', sender_name: 'ANI', ref: 'R1' })], { at, sender_name: 'BUDI', reference_number: 'r1' }).attach?.id, 'A');
  // no. referensi berbeda -> transfer lain
  assert.deepEqual(pickManualTwin([c({ id: 'A', ref: 'R1' })], { at, reference_number: 'R2' }), { attach: null, hold: null });
  // nama mirip dalam 24 jam -> pasti; pilih yang waktunya terdekat
  const two = [c({ id: 'A', sender_name: 'BUDI SANTOSO', at: '2026-12-10T01:00:00Z' }), c({ id: 'B', sender_name: 'BUDI SANTOSO', at: '2026-12-10T09:00:00Z' })];
  assert.equal(pickManualTwin(two, { at, sender_name: 'BUDI S' }).attach?.id, 'B');
  // nama jelas berbeda -> transfer lain
  assert.deepEqual(pickManualTwin([c({ id: 'A', sender_name: 'ANI WIJAYA' })], { at, sender_name: 'BUDI SANTOSO' }), { attach: null, hold: null });
  // nama tak bisa dibandingkan: ≤ 3 jam -> ditahan, lebih dari itu -> bukan
  assert.equal(pickManualTwin([c({ id: 'A', sender_name: 'ANI', at: '2026-12-10T08:00:00Z' })], { at }).hold?.id, 'A');
  assert.deepEqual(pickManualTwin([c({ id: 'A', sender_name: 'ANI', at: '2026-12-10T06:00:00Z' })], { at }), { attach: null, hold: null });
  // lebih dari 24 jam -> bukan
  assert.deepEqual(pickManualTwin([c({ id: 'A', sender_name: 'BUDI', at: '2026-12-08T10:00:00Z' })], { at, sender_name: 'BUDI' }), { attach: null, hold: null });
});

test('input manual: validasi, hak akses, lalu berjalan seperti transaksi dari HP', async () => {
  assert.equal((await manual({ amount: 210000, sender_name: 'SITI AMINAH' }, op)).status, 403);
  assert.equal((await manual({ amount: 210000, sender_name: ' ' })).status, 400);
  assert.equal((await manual({ amount: 210000, sender_name: 'SITI', reason: 'x' })).status, 400);
  assert.equal((await manual({ amount: 210000, sender_name: 'SITI', transaction_time: new Date(Date.now() + 3_600_000).toISOString() })).status, 400);

  // Order POS menunggu dengan nominal sama -> transaksi manual ikut dicocokkan otomatis.
  const order = { order_id: 'ORD-MANUAL-1', customer_name: 'Siti Aminah', amount: 210000, created_at: hoursAgo(2) };
  assert.equal((await h.call('POST', '/api/v1/pos/orders', { headers: pos, body: order })).status, 201);
  const r = await manual({ amount: 210000, sender_name: 'SITI AMINAH', reference_number: 'MUT-001' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.transaction_code, /^TRX-\d{6}$/);

  const t = await h.waitFor(async () => {
    const d = await detail(r.body.id);
    return d.transaction.match_status === 'MATCHED' ? d : null;
  });
  assert.equal(t.transaction.entry_source, 'MANUAL');
  assert.equal(t.transaction.created_by_email, 'admin@test.local');
  assert.equal(t.transaction.manual_reason, 'Notifikasi tidak masuk ke HP');
  assert.equal(t.transaction.pos_order_id, 'ORD-MANUAL-1');
  assert.ok(t.audit.some((a) => a.action === 'transaction.manual_create'));
  const paid = await h.call('GET', '/api/v1/pos/orders/ORD-MANUAL-1/payment', { headers: pos });
  assert.equal(paid.body.paid, true);

  // Tampil di API POS & masuk saldo rekening.
  const list = await h.call('GET', '/api/v1/pos/transactions?amount=210000', { headers: pos });
  assert.equal(list.body.data[0].transaction_id, r.body.transaction_code);
  const bal = (await h.call('GET', '/api/v1/balances', { headers: h.admin })).body.data.find((a) => a.id === source.id);
  assert.ok(Number(bal.system_balance ?? bal.balance ?? 0) >= 210000, JSON.stringify(bal));

  // Filter sumber di dashboard.
  const manualOnly = await h.call('GET', '/api/v1/transactions?entry_source=MANUAL', { headers: h.admin });
  assert.ok(manualOnly.body.data.every((x) => x.entry_source === 'MANUAL'));
  assert.ok(manualOnly.body.data.some((x) => x.id === r.body.id));

  // No. referensi yang sama ditolak.
  const again = await manual({ amount: 210000, sender_name: 'SITI AMINAH', reference_number: 'MUT-001', confirm_duplicate: true });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.details.code, 'REFERENCE_EXISTS');
});

test('input manual: peringatan transaksi mirip, bisa tetap disimpan', async () => {
  assert.equal((await notify({ amount: 220000, sender_name: 'ANDI', transaction_time: hoursAgo(2) })).status, 201);
  const warn = await manual({ amount: 220000, sender_name: 'ANDI', transaction_time: hoursAgo(1) });
  assert.equal(warn.status, 409);
  assert.equal(warn.body.error.details.code, 'POSSIBLE_DUPLICATE');
  assert.equal(warn.body.error.details.similar.length, 1);
  assert.equal(warn.body.error.details.similar[0].sender_name, 'ANDI');
  const ok = await manual({ amount: 220000, sender_name: 'ANDI WIRAWAN', transaction_time: hoursAgo(1), confirm_duplicate: true });
  assert.equal(ok.status, 201);
});

test('notifikasi terlambat dengan nama mirip ditempelkan ke transaksi manual', async () => {
  const m = await manual({ amount: 230000, sender_name: 'BUDI SANTOSO', transaction_time: hoursAgo(5) });
  assert.equal(m.status, 201);
  const late = await notify({ amount: 230000, sender_name: 'BUDI S', reference_number: 'BCA-LATE-1', transaction_time: hoursAgo(5) });
  assert.equal(late.status, 201, JSON.stringify(late.body));
  const res = late.body.results?.[0] ?? late.body;
  assert.equal(res.transaction_id, m.body.id);
  assert.equal(res.confirmed_manual, true);
  assert.equal(await countAmount(230000), 1);

  const d = await detail(m.body.id);
  assert.ok(d.transaction.confirmed_at);
  assert.equal(d.transaction.reference_number, 'BCA-LATE-1');
  assert.equal(d.notification.device_name, 'Android Monitoring 01');
  assert.ok(d.audit.some((a) => a.action === 'transaction.manual_confirm'));
  // Sudah dikonfirmasi HP -> transfer nyata, tak bisa dihapus.
  const del = await h.call('POST', `/api/v1/transactions/${m.body.id}/manual-delete`, { headers: h.admin, body: { reason: 'coba hapus' } });
  assert.equal(del.status, 409);
});

test('notifikasi dengan nama berbeda tetap transaksi baru (transfer lain)', async () => {
  const m = await manual({ amount: 240000, sender_name: 'CITRA DEWI', transaction_time: hoursAgo(1) });
  assert.equal(m.status, 201);
  const other = await notify({ amount: 240000, sender_name: 'DODI', transaction_time: hoursAgo(0.5) });
  const res = other.body.results?.[0] ?? other.body;
  assert.notEqual(res.transaction_id, m.body.id);
  assert.equal(await countAmount(240000), 2);
  const d = await detail(res.transaction_id);
  assert.equal(d.transaction.possible_duplicate_of, null);
  assert.equal(d.transaction.entry_source, 'NOTIFICATION');
});

test('notifikasi yang mungkin sama ditahan; admin menggabungkan', async () => {
  const m = await manual({ amount: 250000, sender_name: 'EKA PUTRI', transaction_time: hoursAgo(1) });
  const order = { order_id: 'ORD-HOLD-1', customer_name: 'Eka', amount: 250000, created_at: hoursAgo(1.2) };
  await h.call('POST', '/api/v1/pos/orders', { headers: pos, body: order });
  // Manual sudah otomatis tertaut ke ORD-HOLD-1; tunggu supaya tak bentrok dengan langkah berikutnya.
  await h.waitFor(async () => (await detail(m.body.id)).transaction.match_status === 'MATCHED');

  // Notifikasi tanpa nama pengirim, 30 menit dari waktu input manual -> ditahan.
  const late = await notify({ amount: 250000, sender_name: null, transaction_time: hoursAgo(0.5) });
  const res = late.body.results?.[0] ?? late.body;
  assert.notEqual(res.transaction_id, m.body.id);
  const held = await detail(res.transaction_id);
  assert.equal(held.transaction.possible_duplicate_of, m.body.id);
  assert.equal(held.transaction.possible_duplicate_code, m.body.transaction_code);
  assert.equal(held.transaction.match_status, 'UNMATCHED');
  assert.equal(held.transaction.pos_visible, false);
  assert.equal(held.transaction.pos_held, true);
  assert.deepEqual((await detail(m.body.id)).held_duplicates.map((x) => x.id), [res.transaction_id]);

  // Tidak tampil & tak bisa dipakai lewat API POS, tak bisa ditautkan dari dashboard.
  const list = await h.call('GET', '/api/v1/pos/transactions?amount=250000', { headers: pos });
  assert.ok(!list.body.data.some((x) => x.transaction_id === held.transaction.transaction_code));
  await h.call('POST', '/api/v1/pos/orders', { headers: pos, body: { order_id: 'ORD-HOLD-2', amount: 250000, created_at: hoursAgo(1) } });
  const posMatch = await h.call('POST', '/api/v1/pos/orders/ORD-HOLD-2/match', { headers: pos, body: { transaction_id: held.transaction.transaction_code } });
  assert.equal(posMatch.status, 404);
  const assign = await h.call('POST', `/api/v1/transactions/${res.transaction_id}/assign`, { headers: h.admin, body: { order_id: 'ORD-HOLD-2' } });
  assert.equal(assign.status, 409);
  assert.equal(assign.body.error.details.code, 'TRANSACTION_ON_HOLD');
  assert.equal((await detail(res.transaction_id)).transaction.match_status, 'UNMATCHED');

  // Hanya admin; lalu gabungkan.
  assert.equal((await h.call('POST', `/api/v1/transactions/${res.transaction_id}/duplicate/merge`, { headers: op, body: {} })).status, 403);
  const merged = await h.call('POST', `/api/v1/transactions/${res.transaction_id}/duplicate/merge`, { headers: h.admin, body: { note: 'sama, cek mutasi' } });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.merged_into, m.body.id);
  assert.equal((await h.call('GET', `/api/v1/transactions/${res.transaction_id}`, { headers: h.admin })).status, 404);
  const d = await detail(m.body.id);
  assert.ok(d.transaction.confirmed_at);
  assert.ok(d.notification);
  assert.equal(d.transaction.pos_order_id, 'ORD-HOLD-1');
  assert.ok(d.audit.some((a) => a.action === 'transaction.duplicate_merge'));
  assert.equal(await countAmount(250000), 1);
});

test('tahanan dilepas: transfer lain, lalu dicocokkan seperti biasa', async () => {
  const m = await manual({ amount: 260000, sender_name: 'FAJAR', transaction_time: hoursAgo(1) });
  const late = await notify({ amount: 260000, sender_name: null, transaction_time: hoursAgo(0.2) });
  const res = late.body.results?.[0] ?? late.body;
  assert.equal((await detail(res.transaction_id)).transaction.possible_duplicate_of, m.body.id);
  await h.call('POST', '/api/v1/pos/orders', { headers: pos, body: { order_id: 'ORD-REL-1', amount: 260000, created_at: hoursAgo(0.3) } });

  const rel = await h.call('POST', `/api/v1/transactions/${res.transaction_id}/duplicate/release`, { headers: h.admin, body: { note: 'beda transfer' } });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  const d = await h.waitFor(async () => {
    const x = await detail(res.transaction_id);
    return x.transaction.match_status !== 'PENDING' ? x : null;
  });
  assert.equal(d.transaction.possible_duplicate_of, null);
  assert.equal(d.transaction.pos_visible, true);
  assert.ok(['MATCHED', 'AMBIGUOUS'].includes(d.transaction.match_status), d.transaction.match_status);
  assert.ok(d.audit.some((a) => a.action === 'transaction.duplicate_release'));
});

test('hapus input manual yang salah: tahanan ikut dilepas', async () => {
  const m = await manual({ amount: 270000, sender_name: 'GITA', transaction_time: hoursAgo(1) });
  const late = await notify({ amount: 270000, sender_name: null, transaction_time: hoursAgo(1) });
  const res = late.body.results?.[0] ?? late.body;
  assert.equal((await detail(res.transaction_id)).transaction.possible_duplicate_of, m.body.id);

  assert.equal((await h.call('POST', `/api/v1/transactions/${m.body.id}/manual-delete`, { headers: op, body: { reason: 'salah input' } })).status, 403);
  assert.equal((await h.call('POST', `/api/v1/transactions/${m.body.id}/manual-delete`, { headers: h.admin, body: { reason: 'x' } })).status, 400);
  const del = await h.call('POST', `/api/v1/transactions/${m.body.id}/manual-delete`, { headers: h.admin, body: { reason: 'Ternyata notifikasinya masuk' } });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.released, 1);
  assert.equal((await h.call('GET', `/api/v1/transactions/${m.body.id}`, { headers: h.admin })).status, 404);
  const freed = await h.waitFor(async () => {
    const x = await detail(res.transaction_id);
    return x.transaction.match_status !== 'PENDING' ? x : null;
  });
  assert.equal(freed.transaction.possible_duplicate_of, null);
  assert.equal(freed.transaction.pos_visible, true);
  const auditLog = await h.call('GET', '/api/v1/audit-logs?action=transaction.manual_delete', { headers: h.admin });
  assert.ok(auditLog.body.data.some((a) => a.before?.transaction_code === m.body.transaction_code));

  // Transaksi dari HP tidak bisa dihapus lewat jalur ini.
  const viaHp = await h.call('POST', `/api/v1/transactions/${res.transaction_id}/manual-delete`, { headers: h.admin, body: { reason: 'coba hapus' } });
  assert.equal(viaHp.status, 400);
});

test('transaksi yang ditahan menjadi pesaing tanpa diubah; setelah digabung, input manual dicocokkan ulang', async () => {
  const m = await manual({ amount: 280000, sender_name: 'HANA', transaction_time: hoursAgo(1) });
  const late = await notify({ amount: 280000, sender_name: null, transaction_time: hoursAgo(0.5) });
  const heldId = (late.body.results?.[0] ?? late.body).transaction_id;
  assert.equal((await detail(heldId)).transaction.possible_duplicate_of, m.body.id);

  await h.call('POST', '/api/v1/pos/orders', { headers: pos, body: { order_id: 'ORD-COMP-1', customer_name: 'Hana', amount: 280000, created_at: hoursAgo(1.2) } });
  const amb = await h.waitFor(async () => {
    const x = await detail(m.body.id);
    return x.transaction.match_status === 'AMBIGUOUS' ? x : null;
  });
  assert.equal(amb.transaction.match_reason, 'competing_transactions');
  const held = await detail(heldId);
  assert.equal(held.transaction.match_status, 'UNMATCHED');
  assert.equal(held.candidates.length, 0);

  const merged = await h.call('POST', `/api/v1/transactions/${heldId}/duplicate/merge`, { headers: h.admin, body: {} });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const done = await h.waitFor(async () => {
    const x = await detail(m.body.id);
    return x.transaction.match_status === 'MATCHED' ? x : null;
  });
  assert.equal(done.transaction.pos_order_id, 'ORD-COMP-1');
  assert.ok(done.transaction.confirmed_at);
});

test('no. referensi sama tapi nominal beda tidak ditempelkan', async () => {
  const m = await manual({ amount: 290000, sender_name: 'IWAN', reference_number: 'R-AMT-1', transaction_time: hoursAgo(1) });
  assert.equal(m.status, 201);
  const late = await notify({ amount: 291000, sender_name: 'IWAN', reference_number: 'R-AMT-1', transaction_time: hoursAgo(1) });
  const res = late.body.results?.[0] ?? late.body;
  assert.equal(res.status, 'duplicate');
  assert.notEqual(res.confirmed_manual, true);
  const d = await detail(m.body.id);
  assert.equal(d.transaction.confirmed_at, null);
  assert.equal(d.notification, null);
});
