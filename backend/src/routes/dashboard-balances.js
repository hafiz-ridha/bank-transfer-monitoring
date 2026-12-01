// Dashboard: saldo per rekening, mutasi, penarikan manual, dan rekonsiliasi saldo.
import { pageParams, pagination } from '../lib/util.js';

const MAX_AMOUNT = 9999999999999;
const dateRe = '^\\d{4}-\\d{2}-\\d{2}$';
const uuidParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const paging = {
  page: { type: 'integer', minimum: 1 },
  page_size: { type: 'integer', minimum: 1, maximum: 200 },
};
const range = {
  date_from: { type: 'string', pattern: dateRe },
  date_to: { type: 'string', pattern: dateRe },
};

export default async function dashboardBalanceRoutes(app) {
  const { balances } = app.services;
  const anyUser = { preHandler: app.requireUser() };
  const adminOnly = { preHandler: app.requireUser(['admin']) };

  // ---------------------------------------------------------------- saldo
  app.get('/balances', anyUser, async () => balances.list());

  app.get('/balances/:id', { ...anyUser, schema: { params: uuidParam } }, async (req) => balances.get(req.params.id));

  // Saldo sistem pada waktu tertentu (pratinjau rekonsiliasi).
  app.get('/balances/:id/at', {
    ...anyUser,
    schema: { params: uuidParam, querystring: { type: 'object', properties: { time: { type: 'string', format: 'date-time' } } } },
  }, async (req) => {
    const at = req.query.time ?? new Date().toISOString();
    await balances.get(req.params.id);
    return { bank_source_id: req.params.id, as_of: new Date(at).toISOString(), balance: await balances.balanceAt(req.params.id, at) };
  });

  app.get('/balances/:id/ledger', {
    ...anyUser,
    schema: {
      params: uuidParam,
      querystring: { type: 'object', properties: { ...paging, ...range, kind: { type: 'string', maxLength: 60 } } },
    },
  }, async (req) => {
    const pp = pageParams(req.query, { defaultSize: 50 });
    const { rows, total, totals } = await balances.ledger(req.params.id, req.query, pp);
    return { data: rows, pagination: pagination(pp.page, pp.pageSize, total), totals };
  });

  // ---------------------------------------------------------------- penarikan
  app.get('/withdrawals', {
    ...anyUser,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...paging, ...range,
          bank_source_id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['active', 'voided', 'all'] },
        },
      },
    },
  }, async (req) => {
    const pp = pageParams(req.query);
    const { rows, total, totals } = await balances.withdrawals(req.query, pp);
    return { data: rows, pagination: pagination(pp.page, pp.pageSize, total), totals };
  });

  app.post('/withdrawals', {
    ...anyUser,
    schema: {
      body: {
        type: 'object',
        required: ['bank_source_id', 'amount'],
        additionalProperties: false,
        properties: {
          bank_source_id: { type: 'string', format: 'uuid' },
          amount: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT },
          occurred_at: { type: 'string', format: 'date-time' },
          category: { type: ['string', 'null'], maxLength: 60 },
          description: { type: ['string', 'null'], maxLength: 200 },
          note: { type: ['string', 'null'], maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => reply.status(201).send(await balances.createWithdrawal(req.body, req.user, req)));

  // Batalkan penarikan / penyesuaian (admin). Entri tidak dihapus.
  app.post('/balance-entries/:id/void', {
    ...adminOnly,
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', minLength: 1, maxLength: 1000 } } },
    },
  }, async (req) => balances.voidEntry(req.params.id, req.body.reason.trim(), req.user, req));

  // ---------------------------------------------------------------- rekonsiliasi
  app.get('/reconciliations', {
    ...anyUser,
    schema: { querystring: { type: 'object', properties: { ...paging, bank_source_id: { type: 'string', format: 'uuid' } } } },
  }, async (req) => {
    const pp = pageParams(req.query);
    const { rows, total } = await balances.reconciliations(req.query, pp);
    return { data: rows, pagination: pagination(pp.page, pp.pageSize, total) };
  });

  app.post('/reconciliations', {
    ...anyUser,
    schema: {
      body: {
        type: 'object',
        required: ['bank_source_id', 'actual_balance'],
        additionalProperties: false,
        properties: {
          bank_source_id: { type: 'string', format: 'uuid' },
          actual_balance: { type: 'integer', minimum: 0, maximum: MAX_AMOUNT },
          as_of: { type: 'string', format: 'date-time' },
          adjust: { type: 'boolean' },
          note: { type: ['string', 'null'], maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => reply.status(201).send(await balances.reconcile(req.body, req.user, req)));
}
