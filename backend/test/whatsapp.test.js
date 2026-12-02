// Notifikasi WhatsApp lewat GOWA: koneksi, perangkat, transaksi masuk, alert, uji kirim, retry.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import { normalizeWaRecipient, parseWaRecipients } from '../src/lib/phone.js';
import { transactionMessage } from '../src/services/whatsapp.js';

// ---------------------------------------------------------------- server GOWA palsu
const gowa = {
  devices: [],
  groups: [],
  sent: [],
  calls: [],
  failSend: false,
  reset() { this.sent = []; this.calls = []; this.failSend = false; },
};
const ok = (results) => new Response(JSON.stringify({ code: 'SUCCESS', message: 'Success', results }), { status: 200, headers: { 'content-type': 'application/json' } });

async function fakeFetch(url, opts = {}) {
  const u = new URL(url);
  if (u.host !== 'gowa.test') return new Response('ok', { status: 200 });
  const headers = opts.headers ?? {};
  gowa.calls.push({ method: opts.method ?? 'GET', path: u.pathname + u.search, auth: headers.authorization, device: headers['x-device-id'] });
  if (headers.authorization !== `Basic ${Buffer.from('admin:rahasia-gowa').toString('base64')}`) {
    return new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Unauthorized' }), { status: 401 });
  }
  const p = u.pathname;
  if (p === '/devices' && (opts.method ?? 'GET') === 'GET') return ok(gowa.devices);
  if (p === '/devices' && opts.method === 'POST') {
    gowa.devices.push({ id: JSON.parse(opts.body).device_id });
    return ok({ id: JSON.parse(opts.body).device_id });
  }
  if (/^\/devices\/[^/]+\/login$/.test(p)) return ok({ qr_link: 'http://localhost:3000/statics/qrcode/scan-qr-1.png', qr_duration: 30 });
  if (p.startsWith('/statics/')) return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } });
  if (/^\/devices\/[^/]+\/login\/code$/.test(p)) return ok({ pair_code: 'ABCD-1234' });
  if (p === '/app/status') return ok({ is_connected: true, is_logged_in: true, device_id: headers['x-device-id'], jid: '6289999@s.whatsapp.net' });
  if (p === '/user/my/groups') return ok({ data: gowa.groups });
  if (p === '/send/message') {
    if (gowa.failSend) return new Response(JSON.stringify({ code: 'INTERNAL_SERVER_ERROR', message: 'device not logged in' }), { status: 500 });
    const body = JSON.parse(opts.body);
    gowa.sent.push({ ...body, device: headers['x-device-id'] });
    return ok({ message_id: `MSG-${gowa.sent.length}`, status: 'sent' });
  }
  return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'not found' }), { status: 404 });
}

let h;
let device;
let op;
before(async () => {
  h = await setup({ fetchImpl: fakeFetch });
  await h.createBankSource();
  device = await h.registerDevice();
  await h.call('POST', '/api/v1/users', { headers: h.admin, body: { email: 'op-wa@test.local', role: 'operator' } });
  op = { authorization: 'Bearer dev:op-wa@test.local' };
});
after(async () => h.close());

const setSettings = (values) => h.call('PUT', '/api/v1/settings', { headers: h.admin, body: { values } });
const messages = async (q = '') => (await h.call('GET', `/api/v1/whatsapp/messages${q}`, { headers: h.admin })).body;

test('nomor tujuan otomatis dikonversi ke format internasional', () => {
  assert.equal(normalizeWaRecipient('0812-3456-7890'), '6281234567890');
  assert.equal(normalizeWaRecipient('+62 812 3456 7890'), '6281234567890');
  assert.equal(normalizeWaRecipient('812 3456 7890'), '6281234567890');
  assert.equal(normalizeWaRecipient('6281234567890'), '6281234567890');
  assert.equal(normalizeWaRecipient('006281234567890'), '6281234567890');
  assert.equal(normalizeWaRecipient('6281234567890@s.whatsapp.net'), '6281234567890');
  assert.equal(normalizeWaRecipient('+60 12-345 6789'), '60123456789');
  assert.equal(normalizeWaRecipient('120363025555555555@g.us'), '120363025555555555@g.us');
  assert.equal(normalizeWaRecipient('0812'), null);
  assert.equal(normalizeWaRecipient('budi'), null);
  assert.deepEqual(parseWaRecipients('0812-3456-7890, +62 813 1111 2222; 081234567890\n'), { valid: ['6281234567890', '6281311112222'], invalid: [] });
  const msg = transactionMessage(
    { id: 'abc', transaction_code: 'TRX-000009', amount: 1250000, sender_name: 'BUDI', bank_code: 'BCA', account_alias: 'BCA Utama', received_time: '2026-12-02T07:05:00Z', reference_number: 'R1' },
    { tz: 'Asia/Jakarta', business: 'Toko', linkBase: 'https://btm.contoh.id' },
  );
  assert.match(msg, /Rp1\.250\.000/);
  assert.match(msg, /14[.:]05 WIB/);
  assert.match(msg, /https:\/\/btm\.contoh\.id\/transactions\/detail\?id=abc/);
});

test('pengaturan nomor: dipisah koma, dinormalkan, nomor salah ditolak', async () => {
  const r = await setSettings({ 'whatsapp.transaction_recipients': '0812-3456-7890, +62 813 1111 2222, 0812 3456 7890' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.find((s) => s.key === 'whatsapp.transaction_recipients').value, ['6281234567890', '6281311112222']);
  const bad = await setSettings({ 'whatsapp.alert_recipients': '0812, budi' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /0812, budi/);
  // Koneksi GOWA tidak bisa diubah lewat /settings biasa
  assert.equal((await setSettings({ 'gowa.password': 'x' })).status, 400);
});

test('koneksi GOWA, device milik aplikasi, login QR & kode', async () => {
  let st = await h.call('GET', '/api/v1/whatsapp/state', { headers: h.admin });
  assert.equal(st.status, 200);
  assert.equal(st.body.configured, false);
  assert.equal((await h.call('GET', '/api/v1/whatsapp/state', { headers: op })).status, 403);
  assert.equal((await h.call('PUT', '/api/v1/whatsapp/connection', { headers: op, body: { base_url: 'https://gowa.test' } })).status, 403);

  const bad = await h.call('PUT', '/api/v1/whatsapp/connection', { headers: h.admin, body: { base_url: 'gowa.test' } });
  assert.equal(bad.status, 400);

  const saved = await h.call('PUT', '/api/v1/whatsapp/connection', { headers: h.admin, body: { base_url: 'https://gowa.test/', username: 'admin', password: 'rahasia-gowa' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.connection.base_url, 'https://gowa.test');
  assert.equal(saved.body.connection.password_set, true);
  assert.equal(saved.body.configured, true);
  assert.equal(saved.body.ok, false); // device aplikasi belum dibuat di GOWA
  assert.match(saved.body.device_id, /^btm-[0-9a-f]{6}$/);
  assert.ok(!JSON.stringify(saved.body).includes('rahasia-gowa'));
  const deviceId = saved.body.device_id;

  // Password tidak pernah muncul di /settings maupun audit log
  const all = await h.call('GET', '/api/v1/settings', { headers: h.admin });
  assert.ok(!JSON.stringify(all.body).includes('rahasia-gowa'));
  const auditLog = await h.call('GET', '/api/v1/audit-logs?action=whatsapp.connection_update', { headers: h.admin });
  assert.ok(!JSON.stringify(auditLog.body).includes('rahasia-gowa'));

  // Password kosong = tidak diubah
  const keep = await h.call('PUT', '/api/v1/whatsapp/connection', { headers: h.admin, body: { base_url: 'https://gowa.test', username: 'admin', password: '' } });
  assert.equal(keep.body.connection.password_set, true);

  const qr = await h.call('POST', '/api/v1/whatsapp/login/qr', { headers: h.admin });
  assert.equal(qr.status, 200, JSON.stringify(qr.body));
  assert.match(qr.body.qr_image, /^data:image\/png;base64,/);
  assert.equal(qr.body.device_id, deviceId);
  assert.deepEqual(gowa.devices.map((d) => d.id), [deviceId]);
  assert.ok(gowa.calls.some((c) => c.path === `/devices/${deviceId}/login` && c.device === deviceId));

  const code = await h.call('POST', '/api/v1/whatsapp/login/code', { headers: h.admin, body: { phone: '0812 3456 7890' } });
  assert.equal(code.status, 200, JSON.stringify(code.body));
  assert.equal(code.body.pair_code, 'ABCD-1234');
  assert.ok(gowa.calls.some((c) => c.path === `/devices/${deviceId}/login/code?phone=6281234567890`));

  st = await h.call('GET', '/api/v1/whatsapp/state', { headers: h.admin });
  assert.equal(st.body.ok, true);
  assert.equal(st.body.jid, '6289999@s.whatsapp.net');

  // Password salah -> error GOWA dilaporkan 502
  await h.call('PUT', '/api/v1/whatsapp/connection', { headers: h.admin, body: { password: 'salah' } });
  const wrong = await h.call('POST', '/api/v1/whatsapp/reconnect', { headers: h.admin });
  assert.equal(wrong.status, 502);
  assert.match(wrong.body.error.message, /401/);
  await h.call('PUT', '/api/v1/whatsapp/connection', { headers: h.admin, body: { password: 'rahasia-gowa' } });
});

test('transaksi masuk langsung dikirim ke semua nomor tujuan', async () => {
  gowa.reset();
  await setSettings({ 'whatsapp.transactions_enabled': true });
  const n = await h.call('POST', '/api/v1/notifications', {
    headers: device.headers(),
    body: h.notification({ parsed: { amount: 275000, sender_name: 'SITI AMINAH', reference_number: 'REF-WA-1' } }),
  });
  assert.equal(n.status, 201, JSON.stringify(n.body));
  await h.waitFor(() => gowa.sent.length === 2);
  assert.deepEqual(gowa.sent.map((m) => m.phone).sort(), ['6281234567890@s.whatsapp.net', '6281311112222@s.whatsapp.net']);
  for (const m of gowa.sent) {
    assert.match(m.message, /Rp275\.000/);
    assert.match(m.message, /SITI AMINAH/);
    assert.match(m.message, new RegExp(n.body.transaction_code));
    assert.match(m.message, /REF-WA-1/);
    assert.match(m.device, /^btm-/);
  }
  const log = await h.waitFor(async () => {
    const l = await messages(`?transaction_id=${n.body.transaction_id}`);
    return l.data.every((m) => m.status === 'SENT') ? l : null;
  });
  assert.equal(log.data.length, 2);
  assert.equal(log.data[0].kind, 'transaction');
  assert.equal(log.data[0].transaction_code, n.body.transaction_code);
  // Operator boleh melihat log, tidak boleh retry
  assert.equal((await h.call('GET', '/api/v1/whatsapp/messages', { headers: op })).status, 200);
  assert.equal((await h.call('POST', `/api/v1/whatsapp/messages/${log.data[0].id}/retry`, { headers: op })).status, 403);

  // Nonaktif -> tidak dikirim
  gowa.reset();
  await setSettings({ 'whatsapp.transactions_enabled': false });
  await h.call('POST', '/api/v1/notifications', { headers: device.headers(), body: h.notification({ parsed: { amount: 10000 } }) });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(gowa.sent.length, 0);
});

test('GOWA gagal -> FAILED, retry manual -> SENT', async () => {
  gowa.reset();
  await setSettings({ 'whatsapp.transactions_enabled': true, 'whatsapp.transaction_recipients': '081234567890' });
  gowa.failSend = true;
  const n = await h.call('POST', '/api/v1/notifications', { headers: device.headers(), body: h.notification({ parsed: { amount: 99000 } }) });
  const failed = await h.waitFor(async () => {
    const l = await messages(`?transaction_id=${n.body.transaction_id}`);
    return l.data[0]?.status === 'FAILED' ? l.data[0] : null;
  });
  assert.equal(failed.attempts, 1);
  assert.match(failed.last_error, /device not logged in/);

  gowa.failSend = false;
  const r = await h.call('POST', `/api/v1/whatsapp/messages/${failed.id}/retry`, { headers: h.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await h.waitFor(async () => (await messages(`?transaction_id=${n.body.transaction_id}`)).data[0].status === 'SENT');
  assert.equal(gowa.sent.length, 1);
  assert.equal((await h.call('POST', `/api/v1/whatsapp/messages/${failed.id}/retry`, { headers: h.admin })).status, 404);
});

test('alert perangkat & pesan uji', async () => {
  gowa.reset();
  await setSettings({ 'whatsapp.alerts_enabled': true, 'whatsapp.alert_recipients': '0813-1111-2222, 120363025555555555@g.us' });
  assert.equal(await h.app.services.alerts.notify('🔴 [HP Kasir] Heartbeat hilang'), true);
  await h.waitFor(() => gowa.sent.length === 2);
  assert.deepEqual(gowa.sent.map((m) => m.phone).sort(), ['120363025555555555@g.us', '6281311112222@s.whatsapp.net']);

  gowa.reset();
  const t = await h.call('POST', '/api/v1/whatsapp/test', { headers: h.admin, body: { to: '0857 0000 1111' } });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal(t.body.ok, true);
  assert.deepEqual(t.body.results.map((x) => x.recipient), ['6285700001111']);
  assert.equal(gowa.sent[0].phone, '6285700001111@s.whatsapp.net');
  const log = await messages('?kind=test');
  assert.equal(log.data[0].status, 'SENT');
  assert.equal((await h.call('POST', '/api/v1/whatsapp/test', { headers: h.admin, body: { to: 'budi' } })).status, 400);
});

test('pilih device yang sudah ada di server GOWA', async () => {
  gowa.reset();
  gowa.devices.push({ id: 'syiar-abc123', phone_number: '6281200002222', display_name: 'Syiar Masjid', state: 'logged_in', jid: '6281200002222:5@s.whatsapp.net', created_at: '2026-11-01T00:00:00Z' });
  const auto = (await h.call('GET', '/api/v1/whatsapp/state', { headers: h.admin })).body.device_id;

  const list = await h.call('GET', '/api/v1/whatsapp/devices', { headers: h.admin });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.legacy, false);
  assert.equal(list.body.device_mode, 'auto');
  assert.deepEqual(list.body.data.map((d) => [d.id, d.current]), [[auto, true], ['syiar-abc123', false]]);
  assert.equal(list.body.data[1].phone_number, '6281200002222');
  assert.equal((await h.call('GET', '/api/v1/whatsapp/devices', { headers: op })).status, 403);
  assert.equal((await h.call('PUT', '/api/v1/whatsapp/device', { headers: op, body: { device_id: 'syiar-abc123' } })).status, 403);

  const missing = await h.call('PUT', '/api/v1/whatsapp/device', { headers: h.admin, body: { device_id: 'tidak-ada' } });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error.message, /tidak ada di server GOWA/);
  assert.equal((await h.call('PUT', '/api/v1/whatsapp/device', { headers: h.admin, body: { device_id: 'a b' } })).status, 400);

  const picked = await h.call('PUT', '/api/v1/whatsapp/device', { headers: h.admin, body: { device_id: 'syiar-abc123' } });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.equal(picked.body.device_id, 'syiar-abc123');
  assert.equal(picked.body.connection.device_mode, 'manual');
  assert.equal(picked.body.ok, true);
  const t = await h.call('POST', '/api/v1/whatsapp/test', { headers: h.admin, body: { to: '0857 0000 1111' } });
  assert.equal(t.body.ok, true);
  assert.equal(gowa.sent.at(-1).device, 'syiar-abc123');
  const auditLog = await h.call('GET', '/api/v1/audit-logs?action=whatsapp.device_select', { headers: h.admin });
  assert.ok(auditLog.body.data.some((a) => a.after?.device_id === 'syiar-abc123'));

  // Device manual dihapus dari server -> pesan jelas
  gowa.devices.splice(gowa.devices.findIndex((d) => d.id === 'syiar-abc123'), 1);
  const gone = await h.call('GET', '/api/v1/whatsapp/state', { headers: h.admin });
  assert.equal(gone.body.ok, false);
  assert.match(gone.body.error, /syiar-abc123" tidak ditemukan/);

  // Kembali ke device otomatis baru
  const back = await h.call('PUT', '/api/v1/whatsapp/device', { headers: h.admin, body: { device_id: null } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.connection.device_mode, 'auto');
  assert.match(back.body.device_id, /^btm-[0-9a-f]{6}$/);
  assert.notEqual(back.body.device_id, auto);
});

test('daftar grup WhatsApp untuk tujuan notifikasi', async () => {
  gowa.reset();
  const state = (await h.call('GET', '/api/v1/whatsapp/state', { headers: h.admin })).body;
  // Device otomatis belum ada di server GOWA -> belum bisa membaca grup
  const none = await h.call('GET', '/api/v1/whatsapp/groups', { headers: h.admin });
  assert.equal(none.status, 400);
  assert.match(none.body.error.message, /Belum ada perangkat/);

  gowa.devices.push({ id: state.device_id, state: 'logged_in' });
  gowa.groups = [
    { JID: '120363416355796813@g.us', Name: 'Tim Kasir', ParticipantCount: 0, Participants: [{ JID: 'a' }, { JID: 'b' }, { JID: 'c' }], IsAnnounce: false },
    { JID: '6281234567890-1600000000@g.us', Name: 'Admin Keuangan', ParticipantCount: 12, IsAnnounce: true },
    { JID: 'status@broadcast', Name: 'bukan grup' },
  ];
  assert.equal((await h.call('GET', '/api/v1/whatsapp/groups', { headers: op })).status, 403);
  const list = await h.call('GET', '/api/v1/whatsapp/groups', { headers: h.admin });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.data, [
    { id: '6281234567890-1600000000@g.us', name: 'Admin Keuangan', participants: 12, announce: true },
    { id: '120363416355796813@g.us', name: 'Tim Kasir', participants: 3, announce: false },
  ]);
  assert.equal(gowa.calls.find((c) => c.path === '/user/my/groups').device, state.device_id);

  // Grup bisa dipakai sebagai tujuan notifikasi transaksi, campur dengan nomor biasa
  const saved = await setSettings({ 'whatsapp.transaction_recipients': ['120363416355796813@g.us', '0812 3456 7890'] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const t = await h.call('POST', '/api/v1/whatsapp/test', { headers: h.admin, body: { to: '120363416355796813@g.us' } });
  assert.equal(t.body.ok, true, JSON.stringify(t.body));
  assert.equal(gowa.sent.at(-1).phone, '120363416355796813@g.us');
});
