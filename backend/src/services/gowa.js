// Klien server GOWA (github.com/aldinokemal/go-whatsapp-web-multidevice), pola sama dengan Syiar Masjid:
// URL + Basic Auth diatur dari dashboard (fallback .env), aplikasi memakai device miliknya sendiri
// (GOWA v8+ multi-device, header X-Device-Id) dan ditautkan lewat scan QR / kode pairing.
import crypto from 'node:crypto';
import { badRequest } from '../lib/util.js';
import { normalizeWaRecipient, toJid } from '../lib/phone.js';

const KEYS = { baseUrl: 'gowa.base_url', username: 'gowa.username', password: 'gowa.password', deviceId: 'gowa.device_id' };
const DEVICE_PREFIX = 'btm';
const NO_DEVICE_MSG = 'Belum ada perangkat WhatsApp untuk aplikasi ini. Tautkan lewat "Scan QR" atau "Kode pairing".';

const isHttpUrl = (s) => {
  try {
    return ['http:', 'https:'].includes(new URL(s).protocol);
  } catch {
    return false;
  }
};

export function createGowaClient({ db, config = {}, log, fetchImpl = globalThis.fetch }) {
  const env = { baseUrl: config.gowaBaseUrl ?? '', username: config.gowaUsername ?? '', password: config.gowaPassword ?? '' };
  let connCache = null;
  let connAt = 0;
  let deviceCache = { id: '', legacy: false, at: 0, key: '' };
  let backoffUntil = 0;
  let backoffMs = 0;

  /* ---------- konfigurasi koneksi (system_settings gowa.*, fallback .env) ---------- */

  async function stored() {
    const rows = await db.many(`SELECT key, value FROM system_settings WHERE key LIKE 'gowa.%'`);
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  async function conn() {
    if (connCache && Date.now() - connAt < 5000) return connCache;
    const s = await stored();
    const pick = (k) => (s[KEYS[k]] != null && s[KEYS[k]] !== '' ? { value: String(s[KEYS[k]]), source: 'app' }
      : env[k] ? { value: env[k], source: 'env' } : { value: '', source: '' });
    const baseUrl = pick('baseUrl');
    const username = pick('username');
    const password = pick('password');
    connCache = {
      baseUrl: baseUrl.value.replace(/\/+$/, ''),
      username: username.value,
      password: password.value,
      deviceId: s[KEYS.deviceId] ? String(s[KEYS.deviceId]) : '',
      source: { base_url: baseUrl.source, username: username.source, password: password.source },
    };
    connAt = Date.now();
    return connCache;
  }

  function resetCaches() {
    connCache = null;
    deviceCache = { id: '', legacy: false, at: 0, key: '' };
    backoffUntil = 0;
    backoffMs = 0;
  }

  async function configured() {
    const c = await conn();
    return Boolean(c.baseUrl && c.username && c.password);
  }

  /** Tampilan aman untuk dashboard: password tidak pernah dikirim balik. */
  async function view() {
    const c = await conn();
    return {
      base_url: c.baseUrl,
      username: c.username,
      password_set: Boolean(c.password),
      source: c.source,
      device_id: c.deviceId || null,
      configured: Boolean(c.baseUrl && c.username && c.password),
    };
  }

  const putSetting = (dbx, key, value, userId) => dbx.query(
    `INSERT INTO system_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), userId],
  );

  /**
   * Menyimpan URL & Basic Auth. Password: undefined/'' = tidak diubah, null = dihapus (kembali ke .env).
   * Mengembalikan ringkasan perubahan (tanpa password) untuk audit.
   */
  async function saveConnection(input, userId, dbx = db) {
    const changes = {};
    if ('base_url' in input) {
      const v = String(input.base_url ?? '').trim().replace(/\/+$/, '');
      if (v && !isHttpUrl(v)) throw badRequest('URL server GOWA harus diawali http:// atau https://');
      await putSetting(dbx, KEYS.baseUrl, v, userId);
      changes.base_url = v;
    }
    if ('username' in input) {
      const v = String(input.username ?? '').trim();
      await putSetting(dbx, KEYS.username, v, userId);
      changes.username = v;
    }
    if (input.password === null) {
      await dbx.query('DELETE FROM system_settings WHERE key = $1', [KEYS.password]);
      changes.password = 'dihapus';
    } else if (typeof input.password === 'string' && input.password !== '') {
      await putSetting(dbx, KEYS.password, input.password, userId);
      changes.password = 'diganti';
    }
    resetCaches();
    return changes;
  }

  /* ---------- HTTP ke GOWA ---------- */

  const authHeader = (c) => `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
  const backoffRemaining = () => Math.max(0, backoffUntil - Date.now());

  function startBackoff() {
    backoffMs = Math.min(10 * 60_000, backoffMs ? backoffMs * 2 : 30_000);
    backoffUntil = Date.now() + backoffMs;
  }

  async function request(path, { method = 'GET', body, deviceId, timeoutMs = 30_000 } = {}) {
    const c = await conn();
    if (!c.baseUrl || !c.username || !c.password) {
      throw Object.assign(badRequest('Koneksi GOWA belum diatur (Pengaturan → WhatsApp).'), { gowaStatus: 0 });
    }
    const wait = backoffRemaining();
    if (wait) {
      throw Object.assign(new Error(`Server GOWA sedang membatasi/bermasalah; dicoba lagi dalam ${Math.ceil(wait / 1000)} detik.`), { gowaStatus: 503, backoff: true });
    }
    const headers = { accept: 'application/json', authorization: authHeader(c) };
    if (body) headers['content-type'] = 'application/json';
    if (deviceId) headers['x-device-id'] = deviceId;

    let res;
    try {
      res = await fetchImpl(c.baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      startBackoff();
      throw Object.assign(new Error(`Tidak bisa menghubungi GOWA di ${c.baseUrl}: ${err.cause?.code || err.message}`), { gowaStatus: 0 });
    }
    // 429 / 502–504: server kewalahan → berhenti sementara dengan jeda yang makin panjang.
    if (res.status === 429 || (res.status >= 502 && res.status <= 504)) startBackoff();
    else backoffMs = 0;

    const json = await res.json().catch(() => ({}));
    if (res.status === 401) throw Object.assign(new Error('GOWA menolak username/password (401).'), { gowaStatus: 401 });
    if (!res.ok || (json.code && json.code !== 'SUCCESS')) {
      throw Object.assign(new Error(`GOWA ${res.status}: ${json.message || res.statusText || 'respons tidak dikenal'}`), { gowaStatus: res.status, gowaCode: json.code });
    }
    return json.results ?? {};
  }

  /* ---------- device milik aplikasi (GOWA v8+ multi-device) ---------- */

  // Dibuat sekali (btm-xxxxxx) dan tidak bisa diubah dari dashboard, sehingga aplikasi TIDAK PERNAH
  // memakai device lain di server GOWA yang dipakai bersama aplikasi lain (mis. Syiar Masjid).
  async function ownDeviceId() {
    const c = await conn();
    if (c.deviceId) return c.deviceId;
    const id = `${DEVICE_PREFIX}-${crypto.randomBytes(3).toString('hex')}`;
    await db.query(
      `INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO NOTHING`,
      [KEYS.deviceId, JSON.stringify(id)],
    );
    connCache = null;
    return (await conn()).deviceId || id;
  }

  async function listDevices() {
    try {
      const r = await request('/devices');
      return Array.isArray(r) ? r : [];
    } catch (err) {
      if (err.gowaStatus === 404) return null; // GOWA versi lama tanpa manajemen device
      throw err;
    }
  }

  // Hasil: id device milik aplikasi, '' untuk GOWA lama tanpa multi-device, atau null bila
  // device aplikasi belum ada di server (dibuat bila create=true).
  async function resolveDevice({ create = false } = {}) {
    const c = await conn();
    const key = `${c.baseUrl}|${c.username}`;
    if (deviceCache.key === key && (deviceCache.id || deviceCache.legacy) && Date.now() - deviceCache.at < 5 * 60_000) return deviceCache.id;

    const devices = await listDevices();
    if (devices === null) {
      deviceCache = { id: '', legacy: true, at: Date.now(), key };
      return '';
    }
    const own = await ownDeviceId();
    if (!devices.some((d) => (d.id ?? d.device_id) === own)) {
      if (!create) return null;
      await request('/devices', { method: 'POST', body: { device_id: own } });
    }
    deviceCache = { id: own, legacy: false, at: Date.now(), key };
    return own;
  }

  async function call(path, opts = {}) {
    const deviceId = await resolveDevice();
    if (deviceId === null) throw Object.assign(badRequest(NO_DEVICE_MSG), { noDevice: true });
    return request(path, { ...opts, deviceId });
  }

  /* ---------- status, login, kirim ---------- */

  /** { configured, ok, connected, logged_in, jid, device_id, legacy, error } — tidak pernah melempar. */
  async function status() {
    const v = await view();
    const base = { configured: v.configured, ok: false, connected: false, logged_in: false, jid: '', device_id: v.device_id, legacy: false, error: null };
    if (!v.configured) return { ...base, error: 'Koneksi GOWA belum diatur' };
    try {
      const deviceId = await resolveDevice();
      if (deviceId === null) return { ...base, device_id: await ownDeviceId(), error: NO_DEVICE_MSG };
      const r = await request('/app/status', { deviceId, timeoutMs: 15_000 });
      const connected = Boolean(r.is_connected);
      const loggedIn = Boolean(r.is_logged_in);
      return {
        ...base,
        ok: connected && loggedIn,
        connected,
        logged_in: loggedIn,
        jid: r.jid || '',
        device_id: deviceId || r.device_id || base.device_id,
        legacy: deviceId === '',
        error: connected && loggedIn ? null : 'Perangkat WhatsApp belum login / terputus',
      };
    } catch (err) {
      return { ...base, error: err.message };
    }
  }

  // qr_link dari GOWA berisi host internalnya (mis. http://localhost:3000/statics/...).
  // Ambil path-nya saja lalu unduh lewat URL GOWA yang dikonfigurasi, dengan Basic Auth.
  async function fetchQrImage(qrLink) {
    const c = await conn();
    const base = new URL(`${c.baseUrl}/`);
    const link = new URL(qrLink, base);
    const prefix = base.pathname.replace(/\/$/, '');
    const p = prefix && !link.pathname.startsWith(`${prefix}/`) ? prefix + link.pathname : link.pathname;
    const res = await fetchImpl(base.origin + p + link.search, { headers: { authorization: authHeader(c) }, signal: AbortSignal.timeout(15_000) });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) throw new Error(`Gagal mengambil gambar QR dari GOWA (${res.status}).`);
    return `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
  }

  async function loginWithQr() {
    const id = await resolveDevice({ create: true });
    let r;
    if (id) {
      try {
        r = await request(`/devices/${encodeURIComponent(id)}/login`, { deviceId: id });
      } catch (err) {
        if (err.gowaStatus !== 404) throw err;
        r = await request('/app/login', { deviceId: id });
      }
    } else {
      r = await request('/app/login');
    }
    if (!r.qr_link) throw badRequest('GOWA tidak mengembalikan QR. Mungkin perangkat sudah login.');
    let qrImage = null;
    let qrError = null;
    try {
      qrImage = await fetchQrImage(r.qr_link);
    } catch (err) {
      qrError = err.message;
    }
    return { qr_image: qrImage, qr_error: qrError, duration: Number(r.qr_duration) || 30, device_id: id || null };
  }

  async function loginWithCode(rawPhone) {
    const phone = normalizeWaRecipient(rawPhone);
    if (!phone || phone.includes('@')) throw badRequest('Nomor WhatsApp tidak valid. Contoh: 081234567890.');
    const id = await resolveDevice({ create: true });
    const q = `phone=${encodeURIComponent(phone)}`;
    let r;
    if (id) {
      try {
        r = await request(`/devices/${encodeURIComponent(id)}/login/code?${q}`, { method: 'POST', deviceId: id });
      } catch (err) {
        if (err.gowaStatus !== 404) throw err;
        r = await request(`/app/login-with-code?${q}`, { deviceId: id });
      }
    } else {
      r = await request(`/app/login-with-code?${q}`);
    }
    if (!r.pair_code) throw badRequest('GOWA tidak mengembalikan kode pairing.');
    return { pair_code: r.pair_code, phone, device_id: id || null };
  }

  const logout = () => call('/app/logout');
  const reconnect = () => call('/app/reconnect');

  /** Kirim teks ke nomor (62…) atau grup (…@g.us). Mengembalikan message_id dari GOWA bila ada. */
  async function sendText(recipient, message) {
    const r = await call('/send/message', { method: 'POST', body: { phone: toJid(recipient), message } });
    return r.message_id || null;
  }

  return {
    configured, view, saveConnection, status, ownDeviceId, loginWithQr, loginWithCode, logout, reconnect, sendText,
    backoffRemaining, resetCaches,
  };
}
