// Tareas periódicas (cada 5 min en producción): vencer reservas, conciliar pagos cuyo aviso
// se perdió y reintentar correos y avisos de Telegram. Aquí se disparan a mano.
import { expect, test } from '@playwright/test';
import { db, sql } from '../helpers/db';
import { runJobs } from '../helpers/jobs';
import { mocks } from '../helpers/mocks';
import { lata, litro, paidOrder, settle, startOrder } from '../helpers/shop';

test.describe.configure({ timeout: 90_000 });

test.describe('reservas vencidas', () => {
  test('checkout abandonado: se cancela el cobro, el pedido y vuelve el stock', async ({ request }) => {
    const v = lata('latte-ice');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 4 }] });
    const fresh = await startOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    await db.expireReservation(order.id);
    await runJobs();

    expect(await db.order(order.id)).toMatchObject({ status: 'canceled', stock_state: 'released', fulfillment: 'canceled' });
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('canceled');
    const events = await db.events(order.id);
    expect(events[events.length - 1].message).toBe('Se venció el tiempo para pagar: el pedido se canceló solo y las unidades volvieron al inventario.');
    // La reserva que aún no vence sigue intacta.
    expect(await db.order(fresh.id)).toMatchObject({ status: 'pending', stock_state: 'reserved' });
    expect(await db.stock(v.id)).toBe(before - 1);
  });

  test('si el pago entró y el aviso se perdió, se confirma en vez de cancelar', async ({ request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' }); // pagó, sin webhook
    await db.expireReservation(order.id);
    await runJobs();
    expect(await db.order(order.id)).toMatchObject({ status: 'paid', stock_state: 'sold' });
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('processed');
    expect((await db.emails(order.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_paid']);
  });

  test('si Mercado Pago no responde, no se cancela nada: se reintenta después', async ({ request }) => {
    const v = litro('detox');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    await db.expireReservation(order.id);
    await mocks.failMp(503, 50);
    try {
      await runJobs();
      expect(await db.order(order.id)).toMatchObject({ status: 'pending', stock_state: 'reserved' });
      expect(await db.stock(v.id)).toBe(before - 1);
    } finally {
      await mocks.failMp(0, 0);
    }
    await runJobs();
    expect(await db.order(order.id)).toMatchObject({ status: 'canceled', stock_state: 'released' });
    expect(await db.stock(v.id)).toBe(before);
  });

  test('un pago en proceso (PSE) con la reserva vencida no se cancela mientras Mercado Pago lo siga procesando', async ({ request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('sunset').id, qty: 1 }] });
    await settle(order, 'pending');
    await db.expireReservation(order.id);
    await runJobs();
    expect(await db.order(order.id)).toMatchObject({ status: 'processing', stock_state: 'reserved' });
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('action_required');
  });
});

test.describe('conciliación', () => {
  test('pago en proceso que se aprueba sin aviso: la tarea lo detecta', async ({ request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await settle(order, 'pending');
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' });
    // Solo revisa pedidos que llevan más de 10 minutos sin cambios.
    await runJobs();
    expect((await db.order(order.id)).status).toBe('processing');
    await db.ageOrder(order.id, 15);
    await runJobs();
    expect((await db.order(order.id)).status).toBe('paid');
  });

  test('pedido pendiente cuyo pago se rechazó sin aviso: libera el stock', async ({ request }) => {
    const v = litro('pink-cloud');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    await mocks.setMpOrder(order.mpOrderId, { status: 'failed', status_detail: 'cc_rejected_insufficient_amount' });
    await db.ageOrder(order.id, 20);
    await runJobs();
    expect(await db.order(order.id)).toMatchObject({ status: 'failed', stock_state: 'released' });
    expect(await db.stock(v.id)).toBe(before);
  });
});

test.describe('reintentos', () => {
  test('correos que fallaron se vuelven a enviar', async ({ request }) => {
    const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const [row] = await sql<{ id: number }[]>`
      insert into email_log (order_id, kind, "to", subject, body, status, attempts, error)
      values (${order.id}, 'team_paid', 'equipo@blend.test', 'Reintento de prueba', 'cuerpo', 'failed', 2, 'Resend respondió 500') returning id`;
    const [gaveUp] = await sql<{ id: number }[]>`
      insert into email_log (order_id, kind, "to", subject, body, status, attempts, error)
      values (${order.id}, 'team_paid', 'equipo@blend.test', 'Sin más intentos', 'cuerpo', 'failed', 5, 'Resend respondió 500') returning id`;
    await runJobs();
    const [after] = await sql`select status, attempts, error from email_log where id = ${row.id}`;
    expect(after).toMatchObject({ status: 'sent', attempts: 3, error: null });
    // A los 5 intentos se deja de insistir.
    const [still] = await sql`select status, attempts from email_log where id = ${gaveUp.id}`;
    expect(still).toMatchObject({ status: 'failed', attempts: 5 });
  });

  test('avisos de Telegram: llegan al chat vinculado, sin datos de contacto, y se reintentan', async ({ request }) => {
    const chatId = `-100${Date.now()}`;
    const [chat] = await sql<{ id: string }[]>`insert into telegram_chat (chat_id, title, type) values (${chatId}, 'Pedidos Blend (prueba)', 'supergroup') returning id`;
    try {
      const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 2 }] });
      const sent = (await mocks.tgMessages()).filter((m) => m.chat_id === chatId);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(`Nueva compra ${order.number}`);
      expect(sent[0].text).toContain('2 × Detox');
      expect(sent[0].text).toContain(order.customer.name);
      expect(sent[0].text).toContain('Armenia');
      expect(sent[0].text).toContain(`/admin/pedidos/${order.id}`);
      // Sin teléfono, correo ni dirección en el historial del chat.
      expect(sent[0].text).not.toContain(order.customer.email);
      expect(sent[0].text).not.toContain('Calle 10');
      expect(sent[0].text).not.toContain('300 123');
      expect((await db.telegramMessages(order.id))[0]).toMatchObject({ status: 'sent', attempts: 1 });

      // Telegram caído: el pago se confirma igual y el aviso queda para reintentar.
      await mocks.failTelegram(chatId, 500);
      const second = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
      expect((await db.order(second.id)).status).toBe('paid');
      expect((await db.telegramMessages(second.id))[0]).toMatchObject({ status: 'failed', attempts: 1 });
      await mocks.failTelegram(chatId, null);
      await runJobs();
      expect((await db.telegramMessages(second.id))[0]).toMatchObject({ status: 'sent', attempts: 2 });
      expect((await mocks.tgMessages()).filter((m) => m.chat_id === chatId && m.text.includes(second.number))).toHaveLength(1);

      // Sacaron al bot del grupo (403): el aviso se descarta y el chat se pausa.
      await mocks.failTelegram(chatId, 403);
      const third = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
      expect((await db.telegramMessages(third.id))[0]).toMatchObject({ status: 'dropped' });
      const [paused] = await sql`select enabled, last_error from telegram_chat where id = ${chat.id}`;
      expect(paused.enabled).toBe(false);
      expect(paused.last_error).toContain('Forbidden');
    } finally {
      await mocks.failTelegram(chatId, null);
      await sql`delete from telegram_chat where id = ${chat.id}`;
    }
  });
});
