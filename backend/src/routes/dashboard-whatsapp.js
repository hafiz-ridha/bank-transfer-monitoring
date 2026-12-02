// Dashboard: koneksi WhatsApp lewat server GOWA (pola sama dengan Syiar Masjid) + log pesan WhatsApp.
import { HttpError, pageParams, pagination } from '../lib/util.js';
import { audit, userActor } from '../services/audit.js';

const uuidParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

// Error dari server GOWA (bukan validasi kita) dilaporkan sebagai 502 agar jelas sumbernya layanan luar.
async function viaGowa(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'GOWA_ERROR', err.message);
  }
}

export default async function dashboardWhatsAppRoutes(app) {
  const { db, gowa, whatsapp } = app.services;
  const anyUser = { preHandler: app.requireUser() };
  const adminOnly = { preHandler: app.requireUser(['admin']) };

  const state = async () => ({ connection: await gowa.view(), ...(await gowa.status()) });

  app.get('/whatsapp/state', adminOnly, state);

  app.put('/whatsapp/connection', {
    ...adminOnly,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          base_url: { type: 'string', maxLength: 300 },
          username: { type: 'string', maxLength: 100 },
          password: { type: ['string', 'null'], maxLength: 300 },
        },
      },
    },
  }, async (req) => {
    const before = await gowa.view();
    await db.tx(async (tx) => {
      const changes = await gowa.saveConnection(req.body, req.user.id, tx);
      await audit(tx, {
        actor: userActor(req.user), action: 'whatsapp.connection_update', entityType: 'settings', entityId: 'gowa',
        before: { base_url: before.base_url, username: before.username, password_set: before.password_set },
        after: changes, req,
      });
    });
    gowa.resetCaches();
    return state();
  });

  // Device yang ada di server GOWA (untuk dipilih admin).
  app.get('/whatsapp/devices', adminOnly, async () => viaGowa(() => gowa.serverDevices()));

  // Grup WhatsApp yang diikuti device terpilih (untuk dijadikan tujuan notifikasi).
  app.get('/whatsapp/groups', adminOnly, async () => ({ data: await viaGowa(() => gowa.listGroups()) }));

  // Pilih device yang sudah ada di server GOWA ({ device_id }) atau kembali ke device otomatis ({ device_id: null }).
  app.put('/whatsapp/device', {
    ...adminOnly,
    schema: {
      body: {
        type: 'object',
        required: ['device_id'],
        additionalProperties: false,
        properties: { device_id: { type: ['string', 'null'], maxLength: 100 } },
      },
    },
  }, async (req) => {
    const target = typeof req.body.device_id === 'string' && req.body.device_id.trim() ? req.body.device_id.trim() : null;
    if (target) await viaGowa(() => gowa.assertDeviceExists(target));
    const before = await gowa.view();
    await db.tx(async (tx) => {
      const after = await gowa.setDevice(target, req.user.id, tx);
      await audit(tx, {
        actor: userActor(req.user), action: 'whatsapp.device_select', entityType: 'settings', entityId: 'gowa',
        before: { device_id: before.device_id, device_mode: before.device_mode }, after, req,
      });
    });
    gowa.resetCaches();
    return state();
  });

  const logAction = (req, action, after) => audit(db, {
    actor: userActor(req.user), action, entityType: 'settings', entityId: 'gowa', after, req,
  });

  app.post('/whatsapp/login/qr', adminOnly, async (req) => {
    const r = await viaGowa(() => gowa.loginWithQr());
    await logAction(req, 'whatsapp.login', { method: 'qr', device_id: r.device_id });
    return r;
  });

  app.post('/whatsapp/login/code', {
    ...adminOnly,
    schema: { body: { type: 'object', required: ['phone'], properties: { phone: { type: 'string', minLength: 6, maxLength: 30 } } } },
  }, async (req) => {
    const r = await viaGowa(() => gowa.loginWithCode(req.body.phone));
    await logAction(req, 'whatsapp.login', { method: 'code', phone: r.phone, device_id: r.device_id });
    return r;
  });

  app.post('/whatsapp/reconnect', adminOnly, async (req) => {
    await viaGowa(() => gowa.reconnect());
    await logAction(req, 'whatsapp.reconnect', null);
    return state();
  });

  app.post('/whatsapp/logout', adminOnly, async (req) => {
    await viaGowa(() => gowa.logout());
    await logAction(req, 'whatsapp.logout', null);
    return state();
  });

  // Body opsional { to: "0812…, 0813…" }; tanpa `to` dikirim ke semua nomor tujuan yang tersimpan.
  app.post('/whatsapp/test', adminOnly, async (req) => {
    const to = req.body?.to;
    if (to != null && (typeof to !== 'string' || to.length > 1000)) throw new HttpError(400, 'BAD_REQUEST', 'to harus teks nomor (pisahkan dengan koma)');
    const r = await whatsapp.sendTest(to);
    await logAction(req, 'whatsapp.test', { recipients: r.results.map((x) => x.recipient), ok: r.ok });
    return r;
  });

  app.get('/whatsapp/messages', anyUser, async (req) => {
    const pp = pageParams(req.query);
    const { rows, total } = await whatsapp.list(req.query, pp);
    return { data: rows, pagination: pagination(pp.page, pp.pageSize, total) };
  });

  app.post('/whatsapp/messages/:id/retry', { ...adminOnly, schema: { params: uuidParam } }, async (req) => {
    const r = await whatsapp.retry(req.params.id);
    await audit(db, { actor: userActor(req.user), action: 'whatsapp.retry', entityType: 'whatsapp_message', entityId: req.params.id, after: r, req });
    return r;
  });
}
