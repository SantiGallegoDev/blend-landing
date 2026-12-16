// Simuladores de los servicios externos: Mercado Pago (API de Orders), Telegram (Bot API) y el
// Deploy Hook de Vercel. Guardan todo en memoria y exponen rutas /_control para que las pruebas
// lean lo que recibió cada uno o cambien el estado de un pago.
import { createHmac, randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { API_ORIGIN, MOCKS_ORIGIN, MP_ACCESS_TOKEN, MP_WEBHOOK_SECRET, PORTS, TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME } from '../setup/env';

export type MpOrder = {
  id: string;
  status: string;
  status_detail: string;
  external_reference: string;
  total_amount: string;
  total_paid_amount: string;
  currency: string;
  checkout_url: string;
  // Lo que mandó el backend al crearla.
  request: Record<string, any> | null;
  idempotencyKey: string | null;
  createdAt: string;
};

type Call = { api: 'mp' | 'tg' | 'vercel'; method: string; path: string; idempotencyKey?: string | null; authorized?: boolean; at: string };

const state = {
  counter: 1000,
  mpOrders: new Map<string, MpOrder>(),
  calls: [] as Call[],
  // Hace fallar las próximas llamadas a la API de Mercado Pago (para probar caídas).
  mpFail: null as null | { status: number; times: number },
  webhooks: [] as { orderId: string; valid: boolean; requestId: string; responseStatus: number; at: string }[],
  tgMessages: [] as { chat_id: string; text: string; at: string }[],
  tgWebhook: { url: '', secret_token: '' },
  // chat_id → código de error que devuelve sendMessage (403 = sacaron al bot).
  tgFail: new Map<string, number>(),
  vercelHooks: [] as string[],
  // Hace fallar las próximas publicaciones: con un código de error, cortando la conexión o sin responder nunca.
  vercelFail: null as null | { mode: 'status' | 'drop' | 'hang'; status: number; times: number },
};

function reset() {
  state.mpOrders.clear();
  state.calls.length = 0;
  state.mpFail = null;
  state.webhooks.length = 0;
  state.tgMessages.length = 0;
  state.tgFail.clear();
  state.vercelHooks.length = 0;
  state.vercelFail = null;
}

async function readBody(req: IncomingMessage): Promise<{ raw: string; json: any; form: URLSearchParams }> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {}
  return { raw, json, form: new URLSearchParams(raw) };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const isText = typeof body === 'string';
  res.writeHead(status, { 'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(isText ? body : JSON.stringify(body));
}

const publicOrder = (o: MpOrder) => ({
  id: o.id,
  status: o.status,
  status_detail: o.status_detail,
  external_reference: o.external_reference,
  total_amount: o.total_amount,
  total_paid_amount: o.total_paid_amount,
  currency: o.currency,
  checkout_url: o.checkout_url,
});

// Aviso de Mercado Pago al backend, firmado igual que el real:
// HMAC-SHA256 de "id:{data.id};request-id:{x-request-id};ts:{ts};" (el id en minúsculas si es alfanumérico).
export async function sendWebhook(orderId: string, opts: { valid?: boolean; requestId?: string; action?: string } = {}) {
  const valid = opts.valid ?? true;
  const requestId = opts.requestId ?? randomUUID();
  const ts = String(Math.floor(Date.now() / 1000));
  const manifestId = /^[a-z0-9]+$/i.test(orderId) ? orderId.toLowerCase() : orderId;
  const manifest = `id:${manifestId};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', valid ? MP_WEBHOOK_SECRET : 'secreto-equivocado').update(manifest).digest('hex');
  const res = await fetch(`${API_ORIGIN}/api/webhooks/mercadopago?data.id=${encodeURIComponent(orderId)}&type=order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-signature': `ts=${ts},v1=${v1}`,
      'x-request-id': requestId,
      'x-forwarded-for': '203.0.113.77',
    },
    body: JSON.stringify({ action: opts.action ?? 'order.processed', type: 'order', data: { id: orderId }, id: requestId }),
  });
  state.webhooks.push({ orderId, valid, requestId, responseStatus: res.status, at: new Date().toISOString() });
  return { status: res.status, requestId };
}

const OUTCOMES: Record<string, { status: string; detail: string; label: string }> = {
  approved: { status: 'processed', detail: 'accredited', label: 'Pagar (aprobado)' },
  rejected: { status: 'failed', detail: 'cc_rejected_other_reason', label: 'Rechazar el pago' },
  pending: { status: 'action_required', detail: 'waiting_transfer', label: 'Dejar pendiente (PSE)' },
};

function checkoutPage(o: MpOrder) {
  const buttons = Object.entries(OUTCOMES)
    .map(([key, v]) => `<form method="post" action="/mp/checkout/${o.id}/decide"><input type="hidden" name="outcome" value="${key}"><button type="submit" data-outcome="${key}">${v.label}</button></form>`)
    .join('');
  return `<!doctype html><html lang="es"><meta charset="utf-8"><title>Mercado Pago (simulador)</title>
<body style="font-family:system-ui;max-width:520px;margin:48px auto;padding:0 16px">
<h1>Mercado Pago · simulador</h1>
<p>Orden <code data-order>${o.id}</code> · estado <code data-status>${o.status}</code></p>
<p>Total a pagar: <strong data-total>${o.total_amount}</strong> ${o.currency}</p>
<div style="display:grid;gap:12px">${buttons}</div>
</body></html>`;
}

async function handleMercadoPago(req: IncomingMessage, res: ServerResponse, path: string) {
  // Página de pago simulada (a donde manda checkout_url).
  let m = path.match(/^\/checkout\/([\w-]+)$/);
  if (m && req.method === 'GET') {
    const o = state.mpOrders.get(m[1]);
    return o ? send(res, 200, checkoutPage(o)) : send(res, 404, 'Orden no encontrada');
  }
  m = path.match(/^\/checkout\/([\w-]+)\/decide$/);
  if (m && req.method === 'POST') {
    const o = state.mpOrders.get(m[1]);
    if (!o) return send(res, 404, 'Orden no encontrada');
    const outcome = OUTCOMES[(await readBody(req)).form.get('outcome') ?? ''];
    if (!outcome) return send(res, 400, 'Resultado desconocido');
    o.status = outcome.status;
    o.status_detail = outcome.detail;
    if (outcome.status === 'processed') o.total_paid_amount = o.total_amount;
    // Como el real: primero avisa por webhook y después devuelve al comprador a la tienda.
    await sendWebhook(o.id).catch(() => {});
    const back = o.request?.config?.online?.success_url ?? '/';
    res.writeHead(303, { Location: back });
    return res.end();
  }

  // API de Orders.
  const authorized = req.headers.authorization === `Bearer ${MP_ACCESS_TOKEN}`;
  const idempotencyKey = (req.headers['x-idempotency-key'] as string | undefined) ?? null;
  state.calls.push({ api: 'mp', method: req.method ?? '', path, idempotencyKey, authorized, at: new Date().toISOString() });
  if (!authorized) return send(res, 401, { message: 'invalid access token', status: 401 });
  if (state.mpFail && state.mpFail.times > 0) {
    state.mpFail.times--;
    return send(res, state.mpFail.status, { message: 'simulated failure', status: state.mpFail.status });
  }

  if (path === '/v1/orders' && req.method === 'POST') {
    const { json } = await readBody(req);
    if (!json || !json.total_amount || !json.external_reference) return send(res, 400, { message: 'bad request' });
    // Misma clave de idempotencia = misma orden (un reintento no crea dos cobros).
    const existing = [...state.mpOrders.values()].find((o) => idempotencyKey && o.idempotencyKey === idempotencyKey);
    if (existing) return send(res, 200, publicOrder(existing));
    const id = `ORDTEST${++state.counter}${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
    const order: MpOrder = {
      id,
      status: 'created',
      status_detail: 'created',
      external_reference: json.external_reference,
      total_amount: String(json.total_amount),
      total_paid_amount: '0',
      currency: 'COP',
      checkout_url: `${MOCKS_ORIGIN}/mp/checkout/${id}`,
      request: json,
      idempotencyKey,
      createdAt: new Date().toISOString(),
    };
    state.mpOrders.set(id, order);
    return send(res, 201, publicOrder(order));
  }

  m = path.match(/^\/v1\/orders\/([\w-]+)$/);
  if (m && req.method === 'GET') {
    const o = state.mpOrders.get(m[1]);
    return o ? send(res, 200, publicOrder(o)) : send(res, 404, { message: 'order not found', status: 404 });
  }
  m = path.match(/^\/v1\/orders\/([\w-]+)\/(cancel|refund)$/);
  if (m && req.method === 'POST') {
    const o = state.mpOrders.get(m[1]);
    if (!o) return send(res, 404, { message: 'order not found', status: 404 });
    if (m[2] === 'cancel') {
      if (!['created', 'action_required', 'processing'].includes(o.status)) return send(res, 400, { message: `cannot cancel an order in status ${o.status}` });
      o.status = 'canceled';
      o.status_detail = 'canceled';
    } else {
      if (o.status !== 'processed') return send(res, 400, { message: `cannot refund an order in status ${o.status}` });
      o.status = 'refunded';
      o.status_detail = 'refunded';
    }
    return send(res, 200, publicOrder(o));
  }
  return send(res, 404, { message: 'not found' });
}

async function handleTelegram(req: IncomingMessage, res: ServerResponse, path: string) {
  const m = path.match(/^\/bot([^/]+)\/(\w+)$/);
  if (!m) return send(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
  state.calls.push({ api: 'tg', method: m[2], path: `/bot***/${m[2]}`, at: new Date().toISOString() });
  if (m[1] !== TELEGRAM_BOT_TOKEN) return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
  const { json } = await readBody(req);
  switch (m[2]) {
    case 'getMe':
      return send(res, 200, { ok: true, result: { id: 123456, is_bot: true, first_name: 'Blend Pruebas', username: TELEGRAM_BOT_USERNAME } });
    case 'getWebhookInfo':
      return send(res, 200, { ok: true, result: { url: state.tgWebhook.url, pending_update_count: 0 } });
    case 'setWebhook':
      state.tgWebhook = { url: json?.url ?? '', secret_token: json?.secret_token ?? '' };
      return send(res, 200, { ok: true, result: true });
    case 'sendMessage': {
      const chat = String(json?.chat_id ?? '');
      const code = state.tgFail.get(chat);
      if (code) return send(res, code, { ok: false, error_code: code, description: code === 403 ? 'Forbidden: bot was kicked from the group chat' : 'Bad Request: simulated' });
      state.tgMessages.push({ chat_id: chat, text: String(json?.text ?? ''), at: new Date().toISOString() });
      return send(res, 200, { ok: true, result: { message_id: state.tgMessages.length } });
    }
    default:
      return send(res, 404, { ok: false, error_code: 404, description: `Method ${m[2]} not simulated` });
  }
}

// Rutas que usan las pruebas para leer o cambiar el estado de los simuladores.
async function handleControl(req: IncomingMessage, res: ServerResponse, path: string) {
  if (path === '/reset' && req.method === 'POST') {
    reset();
    return send(res, 200, { ok: true });
  }
  if (path === '/state' && req.method === 'GET') {
    return send(res, 200, {
      mpOrders: [...state.mpOrders.values()],
      calls: state.calls,
      webhooks: state.webhooks,
      tgMessages: state.tgMessages,
      tgWebhook: state.tgWebhook,
      vercelHooks: state.vercelHooks,
    });
  }
  if (path === '/mp/fail' && req.method === 'POST') {
    const { json } = await readBody(req);
    state.mpFail = json?.times ? { status: Number(json.status ?? 500), times: Number(json.times) } : null;
    return send(res, 200, { ok: true });
  }
  // Crea una orden que no nació en la web (para probar avisos de órdenes ajenas).
  if (path === '/mp/orders' && req.method === 'POST') {
    const { json } = await readBody(req);
    const id = json?.id ?? `ORDAJENA${++state.counter}`;
    state.mpOrders.set(id, {
      id,
      status: json?.status ?? 'processed',
      status_detail: json?.status_detail ?? 'accredited',
      external_reference: json?.external_reference ?? '',
      total_amount: String(json?.total_amount ?? '10000'),
      total_paid_amount: String(json?.total_amount ?? '10000'),
      currency: json?.currency ?? 'COP',
      checkout_url: `${MOCKS_ORIGIN}/mp/checkout/${id}`,
      request: null,
      idempotencyKey: null,
      createdAt: new Date().toISOString(),
    });
    return send(res, 201, { id });
  }
  let m = path.match(/^\/mp\/orders\/([\w-]+)$/);
  if (m && req.method === 'POST') {
    const o = state.mpOrders.get(m[1]);
    if (!o) return send(res, 404, { error: 'orden no encontrada' });
    const { json } = await readBody(req);
    for (const k of ['status', 'status_detail', 'total_amount', 'total_paid_amount', 'currency', 'external_reference'] as const) {
      if (json?.[k] !== undefined) (o as any)[k] = String(json[k]);
    }
    return send(res, 200, o);
  }
  m = path.match(/^\/mp\/orders\/([\w-]+)\/webhook$/);
  if (m && req.method === 'POST') {
    const { json } = await readBody(req);
    return send(res, 200, await sendWebhook(m[1], { valid: json?.valid ?? true, requestId: json?.requestId, action: json?.action }));
  }
  if (path === '/vercel/fail' && req.method === 'POST') {
    const { json } = await readBody(req);
    state.vercelFail = json?.times ? { mode: json.mode ?? 'status', status: Number(json.status ?? 500), times: Number(json.times) } : null;
    return send(res, 200, { ok: true });
  }
  if (path === '/tg/fail' && req.method === 'POST') {
    const { json } = await readBody(req);
    if (json?.code) state.tgFail.set(String(json.chat_id), Number(json.code));
    else state.tgFail.delete(String(json?.chat_id));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'ruta de control desconocida' });
}

export function startMocks(port = PORTS.mocks): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', MOCKS_ORIGIN);
      const path = url.pathname;
      if (path.startsWith('/mp/')) return await handleMercadoPago(req, res, path.slice(3));
      if (path.startsWith('/tg/')) return await handleTelegram(req, res, path.slice(3));
      if (path.startsWith('/_control/')) return await handleControl(req, res, path.slice(9));
      if (path === '/vercel/hook' && req.method === 'POST') {
        state.calls.push({ api: 'vercel', method: 'POST', path, at: new Date().toISOString() });
        const fail = state.vercelFail;
        if (fail && fail.times > 0) {
          if (--fail.times === 0) state.vercelFail = null;
          if (fail.mode === 'drop') return void req.socket.destroy();
          // "hang": no se responde; quien llama tiene que rendirse por su cuenta.
          if (fail.mode === 'hang') return;
          return send(res, fail.status, { error: { code: 'simulated', message: 'simulated failure' } });
        }
        state.vercelHooks.push(new Date().toISOString());
        return send(res, 201, { job: { id: randomUUID(), state: 'PENDING', createdAt: Date.now() } });
      }
      if (path === '/_health') return send(res, 200, { ok: true });
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      send(res, 500, { error: err instanceof Error ? err.message : 'error' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
