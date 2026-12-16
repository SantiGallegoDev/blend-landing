// Checkout completo desde el navegador: formulario → página de pago (simulador de Mercado Pago)
// → regreso a /pedido. Se comprueba lo que ve el comprador y lo que quedó en la base.
import type { Page } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, SITE_ORIGIN, TEAM_EMAIL } from '../setup/env';
import { db } from '../helpers/db';
import { waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { customer, lata, litro, settle, sixPack } from '../helpers/shop';
import { cartPage, comboBuilder, cop, decidePayment, expect, expectCartCount, fillCheckout, goToPayment, orderPage, press, productPage, seedCart, storedCart, test, watchPage } from '../helpers/web';

// Cuenta las peticiones de pago que salen del navegador.
function checkoutRequests(page: Page) {
  const sent: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url() === `${API_ORIGIN}/api/checkout`) sent.push(req.postData() ?? '');
  });
  return sent;
}

const missing = (page: Page, name: string) => page.locator(`form.checkout [name="${name}"]`).evaluate((el: HTMLInputElement) => el.validity.valueMissing);

test.describe('checkout: validaciones del formulario', () => {
  test('con campos obligatorios vacíos no se envía nada y se señala el primero que falta', async ({ page }) => {
    const who = customer('validacion');
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const sent = checkoutRequests(page);

    // Uno por uno: el navegador lleva el foco al primer campo sin llenar.
    await c.submit.click();
    await expect(c.name).toBeFocused();
    expect(await missing(page, 'name')).toBe(true);

    await c.name.fill(who.name);
    await c.submit.click();
    await expect(c.email).toBeFocused();

    await c.email.fill(who.email);
    await c.submit.click();
    await expect(c.phone).toBeFocused();

    await c.phone.fill(who.phone);
    await c.submit.click();
    await expect(c.city).toBeFocused();
    expect(await missing(page, 'city')).toBe(true);

    await c.city.selectOption('Armenia');
    await c.submit.click();
    await expect(c.address).toBeFocused();

    await c.address.fill('Calle 10 # 14-25');
    await c.submit.click();
    await expect(c.consent).toBeFocused();
    expect(await missing(page, 'consent')).toBe(true);

    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    await expect(c.submit).toHaveText('Ir a pagar');
    await expect(c.submit).toBeEnabled();
    expect(sent, 'peticiones de pago enviadas').toHaveLength(0);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);
  });

  test('sin autorizar el tratamiento de datos no hay pedido', async ({ page }) => {
    const who = customer('sinpermiso');
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const sent = checkoutRequests(page);
    await expect(c.consent).not.toBeChecked();
    await expect(c.form.getByRole('link', { name: 'política de privacidad' })).toHaveAttribute('href', '/privacidad');

    await fillCheckout(page, who, { consent: false });
    await c.submit.click();
    await expect(c.consent).toBeFocused();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    expect(sent).toHaveLength(0);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);

    // Marcada la casilla, el mismo formulario sí pasa.
    await c.consent.check();
    await goToPayment(page);
    const [row] = await db.ordersByEmail(who.email);
    expect(row.status).toBe('pending');
    expect(Date.now() - row.consent_at.getTime()).toBeLessThan(30_000);
  });

  test('correo mal escrito: el navegador lo detiene antes de enviar', async ({ page }) => {
    const who = customer('correomalo');
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const sent = checkoutRequests(page);
    await fillCheckout(page, { ...who, email: 'esto-no-es-un-correo' });
    await c.submit.click();
    await expect(c.email).toBeFocused();
    expect(await c.email.evaluate((el: HTMLInputElement) => el.validity.typeMismatch)).toBe(true);
    expect(sent).toHaveLength(0);
  });

  test('datos que el servidor rechaza: muestra el motivo y deja corregir', async ({ page }) => {
    const who = customer('servidor');
    const v = lata('detox');
    const stock = await db.stock(v.id);
    await seedCart(page, { items: [{ variantId: v.id, qty: 2 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.error).toBeHidden();

    // Teléfono con letras.
    await fillCheckout(page, { ...who, phone: 'abc' });
    await c.submit.click();
    await expect(c.error).toBeVisible();
    await expect(c.error).toHaveText('Escribe un teléfono válido');
    await expect(c.error).toHaveAttribute('role', 'alert');
    await expect(c.submit).toBeEnabled();
    await expect(c.submit).toHaveText('Ir a pagar');

    // Nombre de una sola letra.
    await c.phone.fill(who.phone);
    await c.name.fill('A');
    await c.submit.click();
    await expect(c.error).toHaveText('Escribe tu nombre');

    // Dirección demasiado corta.
    await c.name.fill(who.name);
    await c.address.fill('ab');
    await c.submit.click();
    await expect(c.error).toHaveText('Escribe la dirección completa');

    // Nada de esto creó pedidos ni apartó stock, y el carrito sigue igual.
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);
    expect(await db.stock(v.id)).toBe(stock);
    expect((await storedCart(page)).items).toEqual([{ variantId: v.id, qty: 2 }]);

    // Corregido, el error desaparece y se abre el pago.
    await c.address.fill('Carrera 14 # 20-30');
    await goToPayment(page);
    expect(await db.ordersByEmail(who.email)).toHaveLength(1);
  });

  test('mientras se abre el pago el botón queda bloqueado: un solo pedido aunque se pulse varias veces', async ({ page }) => {
    const who = customer('dobleclic');
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const sent = checkoutRequests(page);
    await fillCheckout(page, who);

    // La petición se retiene para poder mirar el botón mientras tanto.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`${API_ORIGIN}/api/checkout`, async (route) => {
      if (route.request().method() === 'POST') await held;
      await route.continue();
    });

    await c.submit.click();
    await expect(c.submit).toBeDisabled();
    await expect(c.submit).toHaveText('Abriendo el pago seguro…');
    await c.submit.click({ force: true });
    await c.submit.dispatchEvent('click');
    release();

    await page.waitForURL(/\/mp\/checkout\//);
    expect(sent).toHaveLength(1);
    expect(await db.ordersByEmail(who.email)).toHaveLength(1);
  });
});

test.describe('checkout: compra completa', () => {
  test('bebidas y six pack, de la ficha al pago aprobado', async ({ page, external }) => {
    const watch = watchPage(page);
    const who = customer('compra');
    const detox = lata('detox');
    const pink = lata('pink-cloud');
    const sunset = lata('sunset');
    const combo = sixPack();
    const before = { detox: await db.stock(detox.id), pink: await db.stock(pink.id), sunset: await db.stock(sunset.id) };
    const total = 2 * detox.price + combo.price + DELIVERY_FEE;

    // 1. Dos latas desde la ficha.
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await p.plus.click();
    await p.add.click();
    await expectCartCount(page, 2);

    // 2. Un six pack armado.
    await page.goto('/combos');
    const b = comboBuilder(page);
    await press(b.plus('Pink Cloud'), 2);
    await press(b.plus('Sunset'), 4);
    await b.add.click();
    await expectCartCount(page, 3);

    // 3. Carrito y datos.
    await page.locator('[data-cart-link]').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(2);
    await expect(c.total).toHaveText(cop(total));
    await fillCheckout(page, who, { city: 'Calarcá', address: 'Carrera 25 # 38-12, casa 4', notes: 'Timbre dañado, llamar al llegar' });

    // 4. Página de pago: Mercado Pago cobra el total que calculó el servidor.
    const mpOrderId = await goToPayment(page);
    await expect(page.locator('[data-total]')).toHaveText(String(total));
    const [pending] = await db.ordersByEmail(who.email);
    expect(pending).toMatchObject({ status: 'pending', stock_state: 'reserved', total, mp_order_id: mpOrderId });
    // El stock se aparta al abrir el pago.
    expect(await db.stock(detox.id)).toBe(before.detox - 2);
    // Mercado Pago recibe el correo del comprador y el detalle con el domicilio.
    const mp = await mocks.mpOrder(mpOrderId);
    expect(mp.request!.payer.email).toBe(who.email);
    expect(mp.request!.items.map((i: { title: string }) => i.title)).toEqual(['Detox · Lata 330 ml', 'Six pack Flow (2 × Pink Cloud, 4 × Sunset)', 'Domicilio Calarcá']);

    // 5. Pago aprobado → vuelve a /pedido.
    const { id } = await decidePayment(page, 'approved');
    expect(id).toBe(pending.id);
    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.number).toHaveText(`Pedido BLD-${pending.number}`);
    await expect(o.text).toHaveText('Te escribimos por WhatsApp para coordinar la entrega en Calarcá.');
    await expect(o.lines).toHaveCount(3);
    await expect(o.lines.nth(0)).toContainText('2 × Detox');
    await expect(o.lines.nth(0)).toContainText('Lata 330 ml');
    await expect(o.lines.nth(0).locator('.price')).toHaveText(cop(2 * detox.price));
    await expect(o.lines.nth(1)).toContainText('1 × Six pack Flow');
    await expect(o.lines.nth(1)).toContainText('2 × Pink Cloud, 4 × Sunset');
    await expect(o.lines.nth(1).locator('.price')).toHaveText(cop(combo.price));
    await expect(o.lines.nth(2)).toContainText('Domicilio · Calarcá');
    await expect(o.lines.nth(2).locator('.price')).toHaveText(cop(DELIVERY_FEE));
    await expect(o.total).toHaveText(cop(total));
    await expect(o.primary).toHaveText('Seguir explorando');
    await expect(o.primary).toHaveAttribute('href', '/bebidas');
    await expect(o.help).toBeVisible();
    // La página no repite datos de contacto ni la dirección.
    await expect(o.root).not.toContainText(who.email);
    await expect(o.root).not.toContainText('Carrera 25');
    await expect(o.root).not.toContainText(who.phone);

    // 6. En la base: pagado, con los datos del formulario y el stock vendido.
    const row = await db.order(id);
    expect(row).toMatchObject({
      status: 'paid',
      stock_state: 'sold',
      fulfillment: 'pending',
      subtotal: total - DELIVERY_FEE,
      delivery_fee: DELIVERY_FEE,
      total,
      customer_name: who.name,
      email: who.email,
      phone: who.phone,
      city: 'Calarcá',
      address: 'Carrera 25 # 38-12, casa 4',
      delivery_notes: 'Timbre dañado, llamar al llegar',
      has_physical: true,
      has_digital: false,
      mp_status: 'processed',
    });
    expect(row.paid_at).not.toBeNull();
    expect(await db.stock(detox.id)).toBe(before.detox - 2);
    expect(await db.stock(pink.id)).toBe(before.pink - 2);
    expect(await db.stock(sunset.id)).toBe(before.sunset - 4);
    const items = await db.items(id);
    expect(items.map((i) => [i.name, i.variant_name, i.quantity, i.total])).toEqual([
      ['Detox', 'Lata 330 ml', 2, 2 * detox.price],
      ['Six pack Flow', '2 × Pink Cloud, 4 × Sunset', 1, combo.price],
    ]);

    // 7. Correos: confirmación al cliente y aviso al equipo.
    const emails = await db.emails(id);
    expect(emails.map((e) => [e.kind, e.to, e.status])).toEqual([
      ['customer_paid', who.email, 'sent'],
      ['team_paid', TEAM_EMAIL, 'sent'],
    ]);
    const mail = await waitForEmail({ to: who.email, subject: `BLD-${pending.number}` });
    expect(mail.subject).toBe(`Blend: tu pedido BLD-${pending.number} está confirmado`);
    expect(mail.text).toContain('Detox');
    expect(mail.text).toContain('Six pack Flow');
    expect(mail.text).toContain('Carrera 25 # 38-12, casa 4');

    // 8. El carrito quedó vacío.
    await expectCartCount(page, 0);
    expect(await storedCart(page)).toEqual({ items: [], bundles: [] });
    await page.goto('/carrito');
    await expect(cartPage(page).empty).toBeVisible();

    // Todo el recorrido sin errores de JavaScript, sin respuestas de error y sin salir del entorno local.
    expect(watch.problems()).toEqual([]);
    expect(external).toEqual([]);
  });

  test('recargar /pedido o abrir su enlace de nuevo muestra el mismo pedido pagado', async ({ page, context }) => {
    const who = customer('recarga');
    const v = litro('detox');
    await seedCart(page, { items: [{ variantId: v.id, qty: 1 }] });
    await page.goto('/carrito');
    await fillCheckout(page, who);
    await goToPayment(page);
    await decidePayment(page, 'approved');
    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    const number = await o.number.textContent();
    const url = page.url();

    await page.reload();
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.number).toHaveText(number!);
    await expect(o.total).toHaveText(cop(v.price + DELIVERY_FEE));

    // En otra pestaña (sin la sesión de compra) el enlace muestra lo mismo.
    const other = await context.newPage();
    await other.goto(url);
    await expect(orderPage(other).title).toHaveText('Gracias, tu pago está confirmado');
    await expect(orderPage(other).number).toHaveText(number!);
    await other.close();

    // Consultar no repite nada: sigue habiendo un solo correo de confirmación.
    const [row] = await db.ordersByEmail(who.email);
    expect((await db.emails(row.id)).filter((e) => e.kind === 'customer_paid')).toHaveLength(1);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (leve): /pedido vacía el carrito cada vez que se abre con un pedido pagado
  // (src/pages/pedido.astro, línea 110: `if (o.status === 'paid') clearCart();`), no solo al volver del pago.
  // carrito.astro (línea 322) guarda `blend.lastOrder` en sessionStorage, al parecer para distinguir ese caso,
  // pero nadie lo lee. Si el comprador arma un carrito nuevo y recarga o reabre la página de un pedido
  // anterior (pestaña que quedó abierta, historial), pierde el carrito nuevo.
  test('reabrir la página de un pedido ya pagado no debería vaciar un carrito nuevo', async ({ page }) => {
    const who = customer('carritonuevo');
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    await fillCheckout(page, who);
    await goToPayment(page);
    await decidePayment(page, 'approved');
    await expect(orderPage(page).title).toHaveText('Gracias, tu pago está confirmado');
    await expectCartCount(page, 0);
    const paidUrl = page.url();

    // Días después: carrito nuevo…
    await page.goto('/bebidas/sunset');
    await page.locator('[data-add]').click();
    await expectCartCount(page, 1);
    // …y se vuelve a abrir la página del pedido anterior.
    await page.goto(paidUrl);
    await expect(orderPage(page).title).toHaveText('Gracias, tu pago está confirmado');
    await expect(orderPage(page).total).toBeVisible();
    expect((await storedCart(page)).items).toEqual([{ variantId: lata('sunset').id, qty: 1 }]);
  });
});

test.describe('checkout: pago rechazado o pendiente', () => {
  test('rechazado: lo explica, conserva el carrito y deja reintentar hasta pagar', async ({ page }) => {
    const who = customer('rechazo');
    const v = lata('sunset');
    const before = await db.stock(v.id);
    await seedCart(page, { items: [{ variantId: v.id, qty: 3 }] });
    await page.goto('/carrito');
    await fillCheckout(page, who);
    const firstMp = await goToPayment(page);
    expect(await db.stock(v.id)).toBe(before - 3);

    const first = await decidePayment(page, 'rejected');
    const o = orderPage(page);
    await expect(o.title).toHaveText('El pago no se completó');
    await expect(o.text).toHaveText('Puedes volver al carrito e intentarlo con otro medio de pago. Si ves un cobro en tu banco, escríbenos por WhatsApp al 311 366 7282 y lo revisamos.');
    await expect(o.number).toHaveText(/^Pedido BLD-\d+$/);
    await expect(o.total).toHaveText(cop(3 * v.price + DELIVERY_FEE));
    await expect(o.primary).toHaveText('Volver al carrito');
    await expect(o.help).toBeVisible();

    // Pedido fallido, stock devuelto, sin correos.
    expect(await db.order(first.id)).toMatchObject({ status: 'failed', stock_state: 'released', paid_at: null });
    expect(await db.stock(v.id)).toBe(before);
    expect(await db.emails(first.id)).toHaveLength(0);

    // El carrito no se tocó: se vuelve y se intenta de nuevo.
    await expectCartCount(page, 3);
    await o.primary.click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.line('Sunset').locator('.qty span')).toHaveText('3');
    await fillCheckout(page, who);
    const secondMp = await goToPayment(page);
    expect(secondMp).not.toBe(firstMp);
    const second = await decidePayment(page, 'approved');
    expect(second.id).not.toBe(first.id);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');

    const orders = await db.ordersByEmail(who.email);
    expect(orders.map((r) => r.status)).toEqual(['failed', 'paid']);
    expect(await db.stock(v.id)).toBe(before - 3);
    expect((await db.emails(second.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_paid']);
    await expectCartCount(page, 0);
  });

  test('pendiente (PSE): queda en proceso y la página se actualiza sola cuando se confirma', async ({ page }) => {
    const who = customer('pse');
    const v = lata('pink-cloud');
    const before = await db.stock(v.id);
    await seedCart(page, { items: [{ variantId: v.id, qty: 2 }] });
    await page.goto('/carrito');
    await fillCheckout(page, who, { city: 'Montenegro' });
    const mpOrderId = await goToPayment(page);
    const { id } = await decidePayment(page, 'pending');

    const o = orderPage(page);
    await expect(o.title).toHaveText('Estamos confirmando tu pago');
    await expect(o.text).toContainText('Con PSE o Efecty puede tardar un poco.');
    await expect(o.number).toHaveText(/^Pedido BLD-\d+$/);
    await expect(o.lines.first()).toContainText('2 × Pink Cloud');
    await expect(o.total).toHaveText(cop(2 * v.price + DELIVERY_FEE));
    await expect(o.primary).toHaveText('Seguir explorando');

    // En proceso: stock apartado, sin correos todavía y el carrito intacto.
    expect(await db.order(id)).toMatchObject({ status: 'processing', stock_state: 'reserved', mp_status: 'action_required', paid_at: null });
    expect(await db.stock(v.id)).toBe(before - 2);
    expect(await db.emails(id)).toHaveLength(0);
    await expectCartCount(page, 2);

    // El banco confirma: la página consulta sola cada pocos segundos, sin recargar.
    await settle({ mpOrderId }, 'approved');
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado', { timeout: 20_000 });
    await expect(o.text).toHaveText('Te escribimos por WhatsApp para coordinar la entrega en Montenegro.');
    expect(await db.order(id)).toMatchObject({ status: 'paid', stock_state: 'sold' });
    await expectCartCount(page, 0);
    expect(await storedCart(page)).toEqual({ items: [], bundles: [] });
  });

  test('salir de Mercado Pago sin pagar: el carrito sigue ahí y se puede volver a intentar', async ({ page }) => {
    const who = customer('abandono');
    const v = lata('americano-ice');
    await seedCart(page, { items: [{ variantId: v.id, qty: 1 }] });
    await page.goto('/carrito');
    await fillCheckout(page, who);
    await goToPayment(page);

    await page.goBack();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.line('Americano Ice')).toBeVisible();
    await expect(c.submit).toBeEnabled();
    await expect(c.submit).toHaveText('Ir a pagar');
    await expectCartCount(page, 1);

    // El pedido abandonado queda esperando el pago; reintentar crea otro y también llega a la página de pago.
    await fillCheckout(page, who);
    await goToPayment(page);
    const orders = await db.ordersByEmail(who.email);
    expect(orders.map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(orders[0].mp_order_id).not.toBe(orders[1].mp_order_id);
  });
});
