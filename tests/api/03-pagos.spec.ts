// Pagos: lo que pasa con el pedido cuando Mercado Pago avisa (webhook) cada resultado posible.
// Regla del sistema: el aviso solo provoca una consulta; el estado real sale de GET /v1/orders/{id}.
import { expect, test } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, TEAM_EMAIL } from '../setup/env';
import { db, sql } from '../helpers/db';
import { waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { customer, lata, litro, paidOrder, publicOrder, seed, settle, startOrder } from '../helpers/shop';

const oneDetox = () => ({ items: [{ variantId: lata('detox').id, qty: 1 }] });

test.describe('pago aprobado', () => {
  test('el pedido queda pagado, el stock vendido y salen los correos', async ({ request }) => {
    const v = lata('detox');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    await settle(order, 'approved');

    const row = await db.order(order.id);
    expect(row).toMatchObject({ status: 'paid', stock_state: 'sold', fulfillment: 'pending', mp_status: 'processed', mp_status_detail: 'accredited', reserved_until: null });
    expect(Date.now() - row.paid_at!.getTime()).toBeLessThan(15_000);
    // El stock ya se había descontado al reservar: pagar no lo vuelve a mover.
    expect(await db.stock(v.id)).toBe(before - 2);
    expect((await db.movements(v.id, order.id)).map((m) => m.reason)).toEqual(['reserve']);

    const events = await db.events(order.id);
    expect(events.map((e) => e.type)).toEqual(['created', 'paid']);
    expect(events[1].message).toBe('Pago aprobado en Mercado Pago');

    const emails = await db.emails(order.id);
    expect(emails.map((e) => [e.kind, e.to, e.status])).toEqual([
      ['customer_paid', order.customer.email, 'sent'],
      ['team_paid', TEAM_EMAIL, 'sent'],
    ]);
    expect(emails[0].subject).toBe(`Blend: tu pedido ${order.number} está confirmado`);
    expect(emails[1].subject).toContain(`Nuevo pedido ${order.number}`);
    expect(emails[1].subject).toContain('Armenia');
    // El correo al cliente se borra de la base tras enviarlo (podía traer enlaces de descarga).
    expect(emails[0].body).toContain('contenido omitido');
    expect(emails[0].html).toBeNull();

    const mail = await waitForEmail({ to: order.customer.email, subject: order.number });
    expect(mail.text).toContain('Detox');
    expect(mail.text).toContain('Calle 10 # 14-25');

    const [event] = await db.webhookEvents(order.mpOrderId);
    expect(event).toMatchObject({ topic: 'order:order.processed', signature_valid: true, error: null });
    expect(event.processed_at).not.toBeNull();

    const pub = await (await publicOrder(request, order.id, order.token)).json();
    expect(pub).toMatchObject({ status: 'paid', fulfillment: 'pending' });
  });

  test('avisos repetidos o simultáneos no duplican correos ni eventos', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' });
    const results = await Promise.all(Array.from({ length: 6 }, () => mocks.webhook(order.mpOrderId)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    // El mismo aviso reenviado (mismo x-request-id), como hace Mercado Pago cuando reintenta.
    await mocks.webhook(order.mpOrderId, { requestId: results[0].requestId });

    expect((await db.order(order.id)).status).toBe('paid');
    expect((await db.events(order.id)).filter((e) => e.type === 'paid')).toHaveLength(1);
    expect((await db.emails(order.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_paid']);
  });

  test('un pedido pagado no retrocede si después llega otro estado', async ({ request }) => {
    const v = lata('sunset');
    const order = await paidOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    const stock = await db.stock(v.id);
    for (const status of ['canceled', 'failed', 'expired', 'created']) {
      await mocks.setMpOrder(order.mpOrderId, { status });
      expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
    }
    const row = await db.order(order.id);
    expect(row.status).toBe('paid');
    expect(row.stock_state).toBe('sold');
    expect(await db.stock(v.id)).toBe(stock);
    expect((await db.events(order.id)).filter((e) => e.type === 'ignored').length).toBeGreaterThanOrEqual(3);
  });
});

test.describe('pago rechazado, pendiente o reintentado', () => {
  test('rechazado: el pedido falla y el stock vuelve', async ({ request }) => {
    const v = litro('detox');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 3 }] });
    expect(await db.stock(v.id)).toBe(before - 3);
    await settle(order, 'rejected');

    expect(await db.order(order.id)).toMatchObject({ status: 'failed', stock_state: 'released', fulfillment: 'canceled', mp_status: 'failed', paid_at: null });
    expect(await db.stock(v.id)).toBe(before);
    expect((await db.movements(v.id, order.id)).map((m) => [m.delta, m.reason])).toEqual([[-3, 'reserve'], [3, 'release']]);
    expect(await db.emails(order.id)).toHaveLength(0);
    expect((await (await publicOrder(request, order.id, order.token)).json()).status).toBe('failed');
  });

  test('rechazado y luego aprobado (el comprador reintenta con otra tarjeta)', async ({ request }) => {
    const v = litro('pink-cloud');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    await settle(order, 'rejected');
    expect(await db.stock(v.id)).toBe(before);
    await settle(order, 'approved');

    expect(await db.order(order.id)).toMatchObject({ status: 'paid', stock_state: 'sold', fulfillment: 'pending' });
    expect(await db.stock(v.id)).toBe(before - 2);
    expect((await db.movements(v.id, order.id)).map((m) => m.reason)).toEqual(['reserve', 'release', 'sale']);
    expect((await db.emails(order.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_paid']);
  });

  test('pendiente (PSE): queda en proceso y aparta el stock 48 horas', async ({ request }) => {
    const v = lata('pink-cloud');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    await settle(order, 'pending');

    const row = await db.order(order.id);
    expect(row).toMatchObject({ status: 'processing', stock_state: 'reserved', mp_status: 'action_required' });
    const hours = (row.reserved_until!.getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThan(49);
    expect(await db.stock(v.id)).toBe(before - 1);
    expect(await db.emails(order.id)).toHaveLength(0);

    await settle(order, 'approved');
    expect(await db.order(order.id)).toMatchObject({ status: 'paid', stock_state: 'sold' });
    expect(await db.stock(v.id)).toBe(before - 1);
  });

  test('pagado tras liberar la reserva y sin stock: queda en "requiere atención"', async ({ request }) => {
    const v = litro('sunset');
    const original = await db.stock(v.id);
    await db.setStock(v.id, 2);
    try {
      const first = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
      await settle(first, 'rejected'); // libera las 2 unidades
      const second = await paidOrder(request, { items: [{ variantId: v.id, qty: 2 }] }); // otro cliente se las lleva
      expect(await db.stock(v.id)).toBe(0);

      await settle(first, 'approved'); // el primero logra pagar después
      const row = await db.order(first.id);
      expect(row.status).toBe('attention');
      expect(row.paid_at).not.toBeNull();
      const events = await db.events(first.id);
      expect(events[events.length - 1].message).toBe('El pago llegó tarde y ya no quedan unidades suficientes de Sunset (1 litro).');
      // No se le confirma al cliente algo que no se puede entregar: el único correo es el aviso al equipo.
      const emails = await db.emails(first.id);
      expect(emails.map((e) => [e.kind, e.to])).toEqual([['team_attention', TEAM_EMAIL]]);
      expect(emails[0].subject).toContain(`Pedido ${first.number} en revisión`);
      expect(await db.stock(v.id)).toBe(0);
      expect((await db.order(second.id)).status).toBe('paid');
    } finally {
      await db.setStock(v.id, original);
    }
  });
});

test.describe('avisos falsos o anómalos', () => {
  test('un aviso sin pago real no marca nada como pagado', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    // Alguien llama al webhook, pero en Mercado Pago la orden sigue sin pagar.
    expect((await mocks.webhook(order.mpOrderId, { valid: false })).status).toBe(200);
    expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
    expect(await db.order(order.id)).toMatchObject({ status: 'pending', stock_state: 'reserved', paid_at: null });
    expect(await db.emails(order.id)).toHaveLength(0);
  });

  test('firma inválida: se registra, y el estado igual sale de consultar a Mercado Pago', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' });
    expect((await mocks.webhook(order.mpOrderId, { valid: false })).status).toBe(200);
    const [event] = await db.webhookEvents(order.mpOrderId);
    expect(event.signature_valid).toBe(false);
    expect((await db.order(order.id)).status).toBe('paid');
  });

  test('monto distinto al del pedido: requiere atención y no se confirma al cliente', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
    expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
    const row = await db.order(order.id);
    expect(row.status).toBe('attention');
    expect(row.paid_at).toBeNull();
    const events = await db.events(order.id);
    expect(events[events.length - 1].message).toMatch(/^Mercado Pago recibió \$\s1\.000, pero el pedido vale \$\s17\.000\.$/);
    expect(10000 + DELIVERY_FEE).toBe(17000);
    // Al cliente no le llega nada; al equipo, el aviso de que hay que revisarlo.
    expect((await db.emails(order.id)).map((e) => [e.kind, e.to])).toEqual([['team_attention', TEAM_EMAIL]]);
    expect((await db.webhookEvents(order.mpOrderId))[0].error).toBe('monto distinto');
  });

  // Auditoría del 15 dic 2026 (P2): un pedido cobrado quedaba en revisión y nadie se enteraba hasta abrir el panel.
  test('pedido en revisión: el equipo recibe el aviso por Telegram y por correo con el motivo en palabras; el cliente, nada', async ({ request }) => {
    const chatId = `-100${Date.now()}`;
    const [chat] = await sql<{ id: string }[]>`insert into telegram_chat (chat_id, title, type) values (${chatId}, 'Pedidos Blend (revisión)', 'supergroup') returning id`;
    try {
      const order = await startOrder(request, oneDetox());
      await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
      expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
      expect((await db.order(order.id)).status).toBe('attention');
      const reason = /Mercado Pago recibió \$\s1\.000, pero el pedido vale \$\s17\.000\./;

      const sent = (await mocks.tgMessages()).filter((m) => m.chat_id === chatId);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(`Pedido ${order.number} en revisión`);
      expect(sent[0].text).toMatch(reason);
      expect(sent[0].text).toContain('Qué hacer:');
      expect(sent[0].text).toContain(`/admin/pedidos/${order.id}`);
      // Como en los avisos de compra: sin correo, teléfono ni dirección en el historial del chat.
      expect(sent[0].text).not.toContain(order.customer.email);
      expect(sent[0].text).not.toContain('300 123');
      expect(sent[0].text).not.toContain('Calle 10');
      expect((await db.telegramMessages(order.id)).map((m) => m.status)).toEqual(['sent']);

      const mail = await waitForEmail({ to: TEAM_EMAIL, subject: `Pedido ${order.number} en revisión` });
      expect(mail.subject).toContain('ya cobrados');
      expect(mail.text).toMatch(reason);
      expect(mail.text).toContain(`/admin/pedidos/${order.id}`);

      // Si Mercado Pago repite el aviso, el equipo no recibe el mismo mensaje otra vez.
      expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
      expect((await mocks.tgMessages()).filter((m) => m.chat_id === chatId)).toHaveLength(1);
      expect((await db.emails(order.id)).map((e) => e.kind)).toEqual(['team_attention']);
      // Al cliente no se le escribe solo: el equipo decide cómo resolverlo.
      expect(await db.emailsTo(order.customer.email)).toHaveLength(0);
    } finally {
      await sql`delete from telegram_chat where id = ${chat.id}`;
    }
  });

  test('moneda distinta a COP: requiere atención', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited', currency: 'USD' });
    await mocks.webhook(order.mpOrderId);
    expect((await db.order(order.id)).status).toBe('attention');
    expect((await db.webhookEvents(order.mpOrderId))[0].error).toBe('moneda distinta');
  });

  test('órdenes de Mercado Pago que no son de la web se ignoran sin error', async () => {
    const foreign = await mocks.createForeignOrder({ external_reference: 'venta-en-punto-fisico-77', status: 'processed' });
    expect((await mocks.webhook(foreign.id)).status).toBe(200);
    expect((await db.webhookEvents(foreign.id))[0]).toMatchObject({ error: 'orden ajena a la web' });

    const unknown = await mocks.createForeignOrder({ external_reference: '11111111-2222-4333-8444-555555555555', status: 'processed' });
    expect((await mocks.webhook(unknown.id)).status).toBe(200);
    expect((await db.webhookEvents(unknown.id))[0]).toMatchObject({ error: 'pedido desconocido' });
  });

  test('una orden pagada de otro pedido no puede pagar este', async ({ request }) => {
    const victim = await startOrder(request, oneDetox());
    // Orden distinta en Mercado Pago que dice ser del pedido de la víctima.
    const forged = await mocks.createForeignOrder({ external_reference: victim.id, status: 'processed', total_amount: 10000 + DELIVERY_FEE });
    expect((await mocks.webhook(forged.id)).status).toBe(200);
    expect((await db.order(victim.id)).status).toBe('pending');
    expect((await db.webhookEvents(forged.id))[0].error).toBe('el id de Mercado Pago no coincide');
  });

  test('avisos de otro tipo o con id inválido se aceptan y no hacen nada', async ({ request }) => {
    const calls = [
      `${API_ORIGIN}/api/webhooks/mercadopago?type=payment&data.id=123456`,
      `${API_ORIGIN}/api/webhooks/mercadopago?type=order`,
      `${API_ORIGIN}/api/webhooks/mercadopago?type=order&data.id=${encodeURIComponent('../../etc/passwd')}`,
      `${API_ORIGIN}/api/webhooks/mercadopago`,
    ];
    for (const url of calls) {
      const res = await request.post(url, { data: { hola: 'mundo' }, headers: { 'x-forwarded-for': '203.0.113.50' } });
      expect(res.status(), url).toBe(200);
    }
    expect(await db.webhookEvents('123456')).toHaveLength(0);
  });

  test('si Mercado Pago no responde, el webhook devuelve 500 para que reintente', async ({ request }) => {
    const order = await startOrder(request, oneDetox());
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' });
    await mocks.failMp(500, 1);
    expect((await mocks.webhook(order.mpOrderId)).status).toBe(500);
    expect((await db.order(order.id)).status).toBe('pending');
    // El reintento de Mercado Pago sí lo aplica.
    expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
    expect((await db.order(order.id)).status).toBe('paid');
  });
});

test.describe('reembolso avisado por Mercado Pago', () => {
  test('el pedido pasa a reembolsado, se cancela la entrega y se revocan las descargas', async ({ request }) => {
    const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }, { variantId: seed().ebook.variantId, qty: 1 }], customer: customer('reembolso') });
    expect((await db.grants(order.id)).filter((g) => !g.revoked_at)).toHaveLength(1);
    await mocks.setMpOrder(order.mpOrderId, { status: 'refunded', status_detail: 'refunded' });
    expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);

    expect(await db.order(order.id)).toMatchObject({ status: 'refunded', fulfillment: 'canceled' });
    expect((await db.grants(order.id)).every((g) => g.revoked_at !== null)).toBe(true);
    // Reembolsado es definitivo.
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed' });
    await mocks.webhook(order.mpOrderId);
    expect((await db.order(order.id)).status).toBe('refunded');
  });
});
