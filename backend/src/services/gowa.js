// Klien server GOWA (github.com/aldinokemal/go-whatsapp-web-multidevice), pola sama dengan Syiar Masjid:
// URL + Basic Auth diatur dari dashboard (fallback .env), aplikasi memakai satu device GOWA
// (GOWA v8+ multi-device, header X-Device-Id) yang ditautkan lewat scan QR / kode pairing.
// Device dibuat otomatis (btm-xxxxxx) atau dipilih admin dari device yang sudah ada di server GOWA.
import crypto from 'node:crypto';
import { badRequest } from '../lib/util.js';
import { isWaGroup, normalizeWaRecipient, toJid } from '../lib/phone.js';

const KEYS = {
  baseUrl: 'gowa.base_url', username: 'gowa.username', password: 'gowa.password',
  deviceId: 'gowa.device_id', deviceMode: 'gowa.device_mode',
};
const DEVICE_PREFIX = 'btm';
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,99}$/;
const NO_DEVICE_MSG = 'Belum ada perangkat WhatsApp untuk aplikasi ini. Tautkan lewat "Scan QR" atau "Kode pairing".';
const missingDeviceMsg = (id) => `Device "${id}" tidak ditemukan di server GOWA. Pilih device lain, atau tautkan lewat "Scan QR" / "Kode pairing" untuk membuatnya ulang.`;

const deviceIdOf = (d) => String(d?.id ?? d?.device_id ?? '');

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
      // auto = dibuat aplikasi; manual = dipilih admin dari device yang sudah ada (bisa dipakai aplikasi lain).
      deviceMode: s[KEYS.deviceMode] === 'manual' ? 'manual' : 'auto',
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
      device_mode: c.deviceMode,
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

  /* ---------- device yang dipakai aplikasi (GOWA v8+ multi-device) ---------- */

  // Default: dibuat sekali (btm-xxxxxx) sehingga tidak bentrok dengan aplikasi lain di server GOWA
  // yang sama (mis. Syiar Masjid). Admin bisa memilih device lain yang sudah ada (mode manual).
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
  // device aplikasi belum ada di server (dibuat bila create=true). fresh=true mengabaikan cache.
  async function resolveDevice({ create = false, fresh = false } = {}) {
    const c = await conn();
    const key = `${c.baseUrl}|${c.username}|${c.deviceId}`;
    if (!fresh && deviceCache.key === key && (deviceCache.id || deviceCache.legacy) && Date.now() - deviceCache.at < 5 * 60_000) return deviceCache.id;

    const devices = await listDevices();
    if (devices === null) {
      deviceCache = { id: '', legacy: true, at: Date.now(), key };
      return '';
    }
    const own = await ownDeviceId();
    if (!devices.some((d) => deviceIdOf(d) === own)) {
      if (!create) return null;
      await request('/devices', { method: 'POST', body: { device_id: own } });
    }
    deviceCache = { id: own, legacy: false, at: Date.now(), key };
    return own;
  }

  const noDeviceMsg = async () => {
    const c = await conn();
    return c.deviceMode === 'manual' ? missingDeviceMsg(c.deviceId) : NO_DEVICE_MSG;
  };

  async function call(path, opts = {}) {
    const deviceId = await resolveDevice();
    if (deviceId === null) throw Object.assign(badRequest(await noDeviceMsg()), { noDevice: true });
    return request(path, { ...opts, deviceId });
  }

  /** Daftar device di server GOWA untuk dipilih admin. legacy=true bila GOWA tanpa multi-device. */
  async function serverDevices() {
    const list = await listDevices();
    const c = await conn();
    if (list === null) return { legacy: true, current: c.deviceId || null, device_mode: c.deviceMode, data: [] };
    const data = list.map((d) => {
      const jid = String(d.jid ?? '');
      return {
        id: deviceIdOf(d),
        phone_number: String(d.phone_number || jid.split('@')[0].split(':')[0] || ''),
        display_name: d.display_name || '',
        state: d.state || '',
        jid,
        created_at: d.created_at ?? null,
        current: deviceIdOf(d) === c.deviceId,
      };
    }).filter((d) => d.id);
    return { legacy: false, current: c.deviceId || null, device_mode: c.deviceMode, data };
  }

  /** Validasi sebelum memilih device yang sudah ada (dipanggil di luar transaksi DB). */
  async function assertDeviceExists(deviceId) {
    if (!DEVICE_ID_RE.test(deviceId)) throw badRequest('ID device tidak valid (huruf, angka, . _ - : @ +; maks. 100 karakter)');
    const list = await listDevices();
    if (list === null) throw badRequest('Server GOWA ini versi lama (tanpa multi-device); pemilihan device tidak didukung.');
    if (!list.some((d) => deviceIdOf(d) === deviceId)) throw badRequest(`Device "${deviceId}" tidak ada di server GOWA.`);
  }

  /**
   * Menyimpan device yang dipakai: id yang sudah ada (mode manual), atau null = buat ID baru otomatis (btm-xxxxxx).
   * Device otomatis baru dibuat di server GOWA saat "Scan QR" / "Kode pairing".
   */
  async function setDevice(deviceId, userId, dbx = db) {
    const id = deviceId ?? `${DEVICE_PREFIX}-${crypto.randomBytes(3).toString('hex')}`;
    const mode = deviceId ? 'manual' : 'auto';
    await putSetting(dbx, KEYS.deviceId, id, userId);
    await putSetting(dbx, KEYS.deviceMode, mode, userId);
    resetCaches();
    return { device_id: id, device_mode: mode };
  }

  /* ---------- status, login, kirim ---------- */

  /** { configured, ok, connected, logged_in, jid, device_id, legacy, error } — tidak pernah melempar. */
  async function status() {
    const v = await view();
    const base = { configured: v.configured, ok: false, connected: false, logged_in: false, jid: '', device_id: v.device_id, legacy: false, error: null };
    if (!v.configured) return { ...base, error: 'Koneksi GOWA belum diatur' };
    try {
      // Cek status selalu memeriksa ulang daftar device (device bisa dihapus dari server GOWA).
      const deviceId = await resolveDevice({ fresh: true });
      if (deviceId === null) return { ...base, device_id: await ownDeviceId(), error: await noDeviceMsg() };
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

  /**
   * Grup WhatsApp yang diikuti device ini (maks. 500, batas protokol WhatsApp) untuk dipilih sebagai tujuan.
   * GOWA mengembalikan types.GroupInfo whatsmeow apa adanya (field PascalCase: JID, Name, ParticipantCount, …).
   */
  async function listGroups() {
    const r = await call('/user/my/groups');
    const list = Array.isArray(r?.data) ? r.data : [];
    return list.map((g) => {
      const id = normalizeWaRecipient(String(g.JID ?? g.jid ?? ''));
      const participants = Number.isFinite(g.ParticipantCount) && g.ParticipantCount > 0
        ? g.ParticipantCount
        : (Array.isArray(g.Participants) ? g.Participants.length : null);
      return {
        id,
        name: String(g.Name ?? g.name ?? '').trim(),
        participants,
        // Grup "hanya admin yang bisa mengirim pesan": kiriman gagal bila nomor pengirim bukan admin grup.
        announce: Boolean(g.IsAnnounce),
      };
    })
      .filter((g) => g.id && isWaGroup(g.id))
      .sort((x, y) => (x.name || x.id).localeCompare(y.name || y.id, 'id'));
  }

  const logout = () => call('/app/logout');
  const reconnect = () => call('/app/reconnect');

  /** Kirim teks ke nomor (62…) atau grup (…@g.us). Mengembalikan message_id dari GOWA bila ada. */
  async function sendText(recipient, message) {
    const r = await call('/send/message', { method: 'POST', body: { phone: toJid(recipient), message } });
    return r.message_id || null;
  }

  return {
    configured, view, saveConnection, status, ownDeviceId, serverDevices, assertDeviceExists, setDevice, loginWithQr, loginWithCode, listGroups, logout, reconnect, sendText,
    backoffRemaining, resetCaches,
  };
}
