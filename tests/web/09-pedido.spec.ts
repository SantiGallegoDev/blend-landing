// Página /pedido: solo muestra un pedido a quien trae su enlace completo (id + token), nunca datos
// personales, y el estado sale siempre del servidor (los parámetros de la URL no cambian nada).
import type { Page } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, lata, paidOrder, seed, settle, startOrder } from '../helpers/shop';
import { cop, expect, expectCartCount, orderPage, seedCart, storedCart, test, watchPage } from '../helpers/web';

const oneDetox = () => ({ items: [{ variantId: lata('detox').id, qty: 1 }] });
const link = (id: string, token: string, extra = '') => `/pedido?id=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}${extra}`;

// Consultas que la página hace a la API de pedidos.
function orderLookups(page: Page) {
  const seen: { url: string; status: number }[] = [];
  page.on('response', (res) => {
    if (res.url().startsWith(`${API_ORIGIN}/api/orders/`)) seen.push({ url: res.url(), status: res.status() });
  });
  return seen;
}

// La página no muestra nada del pedido: ni número, ni productos, ni total.
async function expectNothingRevealed(page: Page, order: { number: string; customer: { name: string; email: string; phone: string } }) {
  const o = orderPage(page);
  await expect(o.number).toHaveText('Tu pedido');
  await expect(o.list).toBeHidden();
  await expect(o.lines).toHaveCount(0);
  await expect(o.totalBox).toBeHidden();
  await expect(o.primary).toBeHidden();
  const text = (await page.locator('main').innerText()).toLowerCase();
  expect(text).not.toContain(order.number.toLowerCase());
  expect(text).not.toContain(order.customer.name.toLowerCase());
  expect(text).not.toContain(order.customer.email.toLowerCase());
  expect(text).not.toContain(order.customer.email.split('@')[1]);
  expect(text).not.toContain('detox');
  expect(text).not.toContain('armenia');
  // Siempre queda una salida: escribir por WhatsApp.
  await expect(o.help).toBeVisible();
  await expect(o.help).toHaveAttribute('href', /^https:\/\/wa\.me\//);
}

test.describe('/pedido sin el enlace completo', () => {
  test('sin parámetros: avisa y no consulta nada', async ({ page }) => {
    const lookups = orderLookups(page);
    const watch = watchPage(page);
    await page.goto('/pedido');
    const o = orderPage(page);
    await expect(o.title).toHaveText('No encontramos tu pedido');
    await expect(o.text).toHaveText('Abre el enlace completo que te llevó a esta página, o escríbenos.');
    await expect(o.number).toHaveText('Tu pedido');
    await expect(o.list).toBeHidden();
    await expect(o.totalBox).toBeHidden();
    await expect(o.help).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(lookups).toEqual([]);
    expect(watch.problems()).toEqual([]);
  });

  test('con solo el id o solo el token: tampoco consulta ni muestra nada', async ({ page, request }) => {
    const order = await paidOrder(request, oneDetox());
    const lookups = orderLookups(page);
    for (const query of [`?id=${order.id}`, `?t=${order.token}`, `?id=${order.id}&t=`, `?id=&t=${order.token}`]) {
      await page.goto(`/pedido${query}`);
      await expect(orderPage(page).title, query).toHaveText('No encontramos tu pedido');
      await expectNothingRevealed(page, order);
    }
    expect(lookups).toEqual([]);
  });
});

test.describe('/pedido con datos que no corresponden', () => {
  test('token equivocado: no revela nada del pedido (ni siquiera que existe)', async ({ page, request }) => {
    const order = await paidOrder(request, { ...oneDetox(), customer: customer('ajeno') });
    const lookups = orderLookups(page);
    const wrong = order.token.split('').reverse().join('');
    expect(wrong).not.toBe(order.token);

    await page.goto(link(order.id, wrong));
    const o = orderPage(page);
    await expect(o.title).toHaveText('No pudimos consultar tu pedido');
    await expect(o.text).toHaveText('Si ya pagaste, tranquilo: te llegará un correo de confirmación. Si no, escríbenos.');
    await expectNothingRevealed(page, order);
    expect(lookups.map((l) => l.status)).toEqual([404]);

    // Un token corto o con un carácter cambiado da exactamente lo mismo.
    for (const token of ['abc', `${order.token.slice(0, -1)}${order.token.endsWith('A') ? 'B' : 'A'}`]) {
      await page.goto(link(order.id, token));
      await expect(o.title).toHaveText('No pudimos consultar tu pedido');
      await expectNothingRevealed(page, order);
    }
    expect(lookups.every((l) => l.status === 404)).toBe(true);
  });

  test('el token de un pedido no abre otro', async ({ page, request }) => {
    const mine = await paidOrder(request, { ...oneDetox(), customer: customer('mio') });
    const other = await paidOrder(request, { ...oneDetox(), customer: customer('otro') });
    const lookups = orderLookups(page);

    await page.goto(link(other.id, mine.token));
    await expect(orderPage(page).title).toHaveText('No pudimos consultar tu pedido');
    await expectNothingRevealed(page, other);
    expect(lookups.map((l) => l.status)).toEqual([404]);

    // Con su propio token sí.
    await page.goto(link(mine.id, mine.token));
    await expect(orderPage(page).number).toHaveText(`Pedido ${mine.number}`);
  });

  test('id inventado, mal formado o con caracteres raros: mismo aviso y la página no se rompe', async ({ page, request }) => {
    const order = await paidOrder(request, oneDetox());
    const watch = watchPage(page);
    let dialogs = 0;
    page.on('dialog', (d) => {
      dialogs++;
      void d.dismiss();
    });
    const ids = ['11111111-2222-4333-8444-555555555555', 'no-es-un-id', '../checkout', '<img src=x onerror=alert(1)>', `${order.id}'--`];
    for (const id of ids) {
      await page.goto(link(id, order.token));
      await expect(orderPage(page).title, id).toHaveText('No pudimos consultar tu pedido');
      await expectNothingRevealed(page, order);
    }
    expect(dialogs).toBe(0);
    expect(watch.pageErrors).toEqual([]);
    // Todas las consultas respondieron "no encontrado"; ninguna tocó otra ruta de la API.
    expect(watch.badResponses.length).toBe(ids.length);
    expect(watch.badResponses.every((r) => r.startsWith(`404 ${API_ORIGIN}/api/orders/`))).toBe(true);
  });
});

test.describe('/pedido con el enlace correcto', () => {
  test('muestra el estado y el detalle, pero no los datos personales', async ({ page, request }) => {
    const who = customer('privado');
    const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 2 }], customer: who, delivery: { city: 'Filandia', address: 'Calle Real # 7-21, segundo piso', notes: 'Preguntar por doña Marta' } });
    await page.goto(link(order.id, order.token));
    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.number).toHaveText(`Pedido ${order.number}`);
    await expect(o.lines).toHaveCount(2);
    await expect(o.lines.nth(0)).toContainText('2 × Detox');
    await expect(o.lines.nth(1)).toContainText('Domicilio · Filandia');
    await expect(o.total).toHaveText(cop(2 * lata('detox').price + DELIVERY_FEE));

    const text = await page.locator('main').innerText();
    expect(text).not.toContain(who.email);
    expect(text).not.toContain(who.name);
    expect(text).not.toContain(who.phone);
    expect(text).not.toContain('Calle Real');
    expect(text).not.toContain('doña Marta');
    // Tampoco viajan en la respuesta de la API que usa la página.
    const api = await (await request.get(`${API_ORIGIN}/api/orders/${order.id}?t=${order.token}`, { headers: { origin: SITE_ORIGIN } })).text();
    for (const secret of [who.email, who.name, who.phone, 'Calle Real', 'doña Marta']) expect(api).not.toContain(secret);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (leve, en el backend): el correo se oculta con
  // `o.email.replace(/^(.{2}).*(@.*)$/, '$1•••$2')` (backend/src/lib/orders.ts, línea 440). Si antes de la @
  // hay una sola letra, la expresión no coincide y el correo sale completo en la API y en /pedido.
  test('correo con una sola letra antes de la @: también debería mostrarse oculto', async ({ page, request }) => {
    const who = { ...customer('unaletra'), email: `a@${Date.now().toString(36)}.clientes.test` };
    const order = await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }], customer: who });
    await page.goto(link(order.id, order.token));
    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.text).toContainText('Te enviamos los e-books a');
    await expect(o.text).not.toContainText(who.email, { timeout: 2000 });
  });

  test('parámetros de "pago aprobado" en la URL no cambian el estado ni vacían el carrito', async ({ page, request }) => {
    const order = await startOrder(request, oneDetox());
    await seedCart(page, { items: [{ variantId: lata('sunset').id, qty: 2 }] });

    await page.goto(link(order.id, order.token, '&status=approved&collection_status=approved&payment_id=123456&paid=1'));
    const o = orderPage(page);
    await expect(o.title).toHaveText('Estamos confirmando tu pago');
    await expect(o.number).toHaveText(`Pedido ${order.number}`);
    expect((await db.order(order.id)).status).toBe('pending');
    expect(await db.emails(order.id)).toHaveLength(0);
    // Sin pago confirmado el carrito no se toca.
    await expectCartCount(page, 2);
    expect((await storedCart(page)).items).toEqual([{ variantId: lata('sunset').id, qty: 2 }]);
  });

  test('cada estado tiene su mensaje: cancelado, reembolsado y en revisión', async ({ page, request }) => {
    const o = orderPage(page);

    // Vencido o cancelado en Mercado Pago.
    const canceled = await startOrder(request, oneDetox());
    await settle(canceled, 'expired');
    await page.goto(link(canceled.id, canceled.token));
    await expect(o.title).toHaveText('El pago se canceló');
    await expect(o.text).toHaveText('El tiempo para pagar venció o se canceló el pago. Si ves un cobro en tu banco, escríbenos por WhatsApp al 311 366 7282 y lo revisamos.');
    await expect(o.primary).toHaveText('Volver al carrito');
    await expect(o.primary).toHaveAttribute('href', '/carrito');

    // Reembolsado.
    const refunded = await paidOrder(request, oneDetox());
    await mocks.setMpOrder(refunded.mpOrderId, { status: 'refunded', status_detail: 'refunded' });
    expect((await mocks.webhook(refunded.mpOrderId)).status).toBe(200);
    await page.goto(link(refunded.id, refunded.token));
    await expect(o.title).toHaveText('Pedido reembolsado');
    await expect(o.text).toHaveText('El dinero vuelve por el mismo medio de pago.');
    await expect(o.primary).toHaveText('Seguir explorando');

    // Pago con un monto que no coincide: queda en revisión y no se confirma al comprador.
    const odd = await startOrder(request, oneDetox());
    await mocks.setMpOrder(odd.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
    expect((await mocks.webhook(odd.mpOrderId)).status).toBe(200);
    expect((await db.order(odd.id)).status).toBe('attention');
    await page.goto(link(odd.id, odd.token));
    await expect(o.title).toHaveText('Estamos revisando tu pedido');
    await expect(o.text).toHaveText('Te escribimos para confirmarlo. Si prefieres, escríbenos por WhatsApp al 311 366 7282.');
    await expect(o.root).not.toContainText('confirmado');
  });

  test('demasiadas consultas seguidas: aviso tranquilo y, pasado el límite, vuelve a mostrar el pedido', async ({ page, request }) => {
    const order = await paidOrder(request, oneDetox());
    // 60 consultas en un minuto desde la misma dirección que el navegador (sin cabecera de IP).
    for (let i = 0; i < 60; i++) {
      const res = await request.get(`${API_ORIGIN}/api/orders/${order.id}?t=${order.token}`, { headers: { origin: SITE_ORIGIN } });
      expect(res.status(), `consulta ${i + 1}`).toBe(200);
    }
    const lookups = orderLookups(page);
    await page.goto(link(order.id, order.token));
    const o = orderPage(page);
    await expect(o.title).toHaveText('No pudimos consultar tu pedido');
    await expect(o.text).toContainText('Si ya pagaste, tranquilo');
    expect(lookups.map((l) => l.status)).toEqual([429]);

    await db.clearRateLimits();
    await page.reload();
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.number).toHaveText(`Pedido ${order.number}`);
  });
});
