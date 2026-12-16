// Cuando algo sale mal al pagar: el comprador debe ver un mensaje claro, conservar su carrito
// y poder reintentar. Cada caso deja el entorno como lo encontró.
import type { Page } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db, sql } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, lata, litro, sixPack } from '../helpers/shop';
import { cartPage, cop, decidePayment, expect, expectCartCount, fillCheckout, goToPayment, seedCart, storedCart, test } from '../helpers/web';

// Carrito con una bebida y el formulario lleno, listo para pulsar "Ir a pagar".
async function readyToPay(page: Page, tag: string, items: { variantId: string; qty: number }[], city = 'Armenia') {
  const who = customer(tag);
  await seedCart(page, { items });
  await page.goto('/carrito');
  await fillCheckout(page, who, { city });
  return { who, c: cartPage(page) };
}

// Tras un error: sigue en el carrito, con el botón listo y los productos intactos.
async function expectRecoverable(page: Page, items: { variantId: string; qty: number }[]) {
  const c = cartPage(page);
  await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
  await expect(c.submit).toBeEnabled();
  await expect(c.submit).toHaveText('Ir a pagar');
  await expect(c.lines).toHaveCount(items.length);
  expect((await storedCart(page)).items).toEqual(items);
}

test.describe('errores al pagar', () => {
  test('stock insuficiente al pagar: dice cuál producto, no crea pedido y deja ajustar', async ({ page }) => {
    const v = lata('detox');
    const items = [{ variantId: v.id, qty: 3 }];
    const { who, c } = await readyToPay(page, 'sinstock', items);

    // Mientras llenaba el formulario, otro cliente se llevó casi todo.
    await db.setStock(v.id, 2);
    await c.submit.click();
    await expect(c.error).toBeVisible();
    await expect(c.error).toHaveText('No hay suficientes unidades de Detox (Lata 330 ml). Ajusta la cantidad.');
    await expectRecoverable(page, items);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);
    expect(await db.stock(v.id)).toBe(2);

    // Ajusta a lo que hay y ahora sí pasa a pagar.
    await c.line('Detox').getByRole('button', { name: 'Quitar uno' }).click();
    await expect(c.line('Detox').locator('.qty span')).toHaveText('2');
    await goToPayment(page);
    expect(await db.stock(v.id)).toBe(0);
    const [row] = await db.ordersByEmail(who.email);
    expect(row).toMatchObject({ status: 'pending', stock_state: 'reserved', total: 2 * v.price + row.delivery_fee });

    // Se rechaza el pago para que la reserva se libere.
    await decidePayment(page, 'rejected');
    expect(await db.stock(v.id)).toBe(2);
  });

  test('stock insuficiente en un pedido de varios productos: no aparta nada a medias', async ({ page }) => {
    const ok = litro('sunset');
    const short = lata('pink-cloud');
    const okBefore = await db.stock(ok.id);
    const items = [{ variantId: ok.id, qty: 1 }, { variantId: short.id, qty: 4 }];
    const { who, c } = await readyToPay(page, 'amedias', items);
    await db.setStock(short.id, 1);

    await c.submit.click();
    await expect(c.error).toHaveText('No hay suficientes unidades de Pink Cloud (Lata 330 ml). Ajusta la cantidad.');
    await expectRecoverable(page, items);
    expect(await db.stock(ok.id)).toBe(okBefore);
    expect(await db.stock(short.id)).toBe(1);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);
  });

  test('Mercado Pago caído: mensaje amable, carrito intacto, stock devuelto y reintento que funciona', async ({ page }) => {
    const v = lata('americano-ice');
    const before = await db.stock(v.id);
    const items = [{ variantId: v.id, qty: 2 }];
    const { who, c } = await readyToPay(page, 'mpcaido', items);

    await mocks.failMp(500, 1);
    try {
      await c.submit.click();
      await expect(c.error).toBeVisible();
      await expect(c.error).toHaveText('No pudimos abrir el pago. Inténtalo de nuevo en un momento.');
      await expectRecoverable(page, items);
      await expectCartCount(page, 2);

      // El intento quedó registrado como fallido y no retuvo stock.
      const [failed] = await db.ordersByEmail(who.email);
      expect(failed).toMatchObject({ status: 'failed', stock_state: 'released', mp_order_id: null });
      expect(await db.stock(v.id)).toBe(before);

      // Mercado Pago vuelve: el mismo botón ahora abre el pago.
      await goToPayment(page);
      const orders = await db.ordersByEmail(who.email);
      expect(orders.map((o) => o.status)).toEqual(['failed', 'pending']);
      expect(await db.stock(v.id)).toBe(before - 2);
      await decidePayment(page, 'approved');
      expect((await db.ordersByEmail(who.email)).map((o) => o.status)).toEqual(['failed', 'paid']);
    } finally {
      await mocks.failMp(500, 0);
    }
  });

  test('Mercado Pago rechaza las credenciales: mismo mensaje, sin detalles técnicos', async ({ page }) => {
    const v = lata('detox');
    const items = [{ variantId: v.id, qty: 1 }];
    const { c } = await readyToPay(page, 'mp401', items);
    await mocks.failMp(401, 1);
    try {
      await c.submit.click();
      await expect(c.error).toHaveText('No pudimos abrir el pago. Inténtalo de nuevo en un momento.');
      await expect(c.error).not.toContainText(/401|token|simulated/i);
      await expectRecoverable(page, items);
    } finally {
      await mocks.failMp(500, 0);
    }
  });

  test('límite de intentos: tras 10 envíos seguidos pide esperar y no crea más pedidos', async ({ page }) => {
    const v = lata('detox');
    const items = [{ variantId: v.id, qty: 1 }];
    const { who, c } = await readyToPay(page, 'limite', items);

    // Diez envíos rechazados por un teléfono inválido (cada uno cuenta como intento).
    await c.phone.fill('abc');
    for (let i = 1; i <= 10; i++) {
      const answered = page.waitForResponse((res) => res.url() === `${API_ORIGIN}/api/checkout` && res.request().method() === 'POST');
      await c.submit.click();
      expect((await answered).status(), `intento ${i}`).toBe(400);
      await expect(c.submit).toBeEnabled();
    }
    await expect(c.error).toHaveText('Escribe un teléfono válido');

    // El undécimo, ya con los datos buenos, se frena.
    await c.phone.fill(who.phone);
    const blocked = page.waitForResponse((res) => res.url() === `${API_ORIGIN}/api/checkout` && res.request().method() === 'POST');
    await c.submit.click();
    expect((await blocked).status()).toBe(429);
    await expect(c.error).toHaveText('Hiciste demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.');
    await expectRecoverable(page, items);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);

    // Pasada la espera (aquí se borra el contador) puede pagar sin volver a llenar nada.
    await db.clearRateLimits();
    await goToPayment(page);
    expect(await db.ordersByEmail(who.email)).toHaveLength(1);
  });

  test('producto retirado del catálogo después de publicar la web', async ({ page }) => {
    const v = litro('pink-cloud');
    const items = [{ variantId: v.id, qty: 1 }];
    const { who, c } = await readyToPay(page, 'retirado', items);
    await sql`update variant set active = false where id = ${v.id}`;
    try {
      await c.submit.click();
      await expect(c.error).toHaveText('Uno de los productos ya no está disponible. Revisa tu carrito.');
      await expectRecoverable(page, items);
      expect(await db.ordersByEmail(who.email)).toHaveLength(0);
    } finally {
      await sql`update variant set active = true where id = ${v.id}`;
    }
  });

  test('municipio que el panel dejó de atender después de publicar la web', async ({ page }) => {
    const v = lata('sunset');
    const items = [{ variantId: v.id, qty: 1 }];
    const { who, c } = await readyToPay(page, 'municipio', items, 'Salento');
    const before = await db.delivery();
    await db.setDelivery({ ...before, cities: before.cities.filter((city) => city !== 'Salento') });
    try {
      await c.submit.click();
      await expect(c.error).toHaveText('Por ahora no hacemos entregas en Salento.');
      await expectRecoverable(page, items);
      expect(await db.ordersByEmail(who.email)).toHaveLength(0);

      // Con otro municipio sí se puede.
      await c.city.selectOption('Armenia');
      await goToPayment(page);
      expect((await db.ordersByEmail(who.email))[0].city).toBe('Armenia');
    } finally {
      await db.setDelivery(before);
    }
  });

  test('domicilio sin tarifa en el panel: manda a coordinar por WhatsApp', async ({ page }) => {
    const v = lata('sunset');
    const items = [{ variantId: v.id, qty: 1 }];
    const { who, c } = await readyToPay(page, 'sintarifa', items);
    const before = await db.delivery();
    await db.setDelivery({ ...before, fee: null });
    try {
      await c.submit.click();
      await expect(c.error).toHaveText('Por ahora coordinamos los domicilios por WhatsApp. Escríbenos al 311 366 7282.');
      await expectRecoverable(page, items);
      expect(await db.ordersByEmail(who.email)).toHaveLength(0);
    } finally {
      await db.setDelivery(before);
    }
    expect((await db.delivery()).fee).toBe(before.fee);
  });
});

test.describe('pedidos grandes', () => {
  test('diez cajas en un pedido: se puede pagar', async ({ page }) => {
    const who = customer('diezcajas');
    const flavors = [lata('detox').id, lata('pink-cloud').id, lata('sunset').id];
    await seedCart(page, { bundles: Array.from({ length: 10 }, (_, i) => ({ bundleId: sixPack().id, picks: [{ variantId: flavors[i % 3], qty: 6 }] })) });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(10);
    await expect(c.total).toHaveText(cop(10 * sixPack().price + DELIVERY_FEE));
    await fillCheckout(page, who);
    await goToPayment(page);
    const [row] = await db.ordersByEmail(who.email);
    expect(row.total).toBe(10 * sixPack().price + DELIVERY_FEE);
    // Se rechaza para liberar las 60 latas apartadas.
    await decidePayment(page, 'rejected');
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (medio-bajo): el carrito deja juntar las cajas que se quiera, pero el servidor
  // admite máximo 10 por pedido (backend/src/lib/orders.ts, líneas 37-40: `.max(10)` sin mensaje propio)
  // y la web muestra tal cual el primer mensaje de validación (src/pages/carrito.astro, línea 320).
  // Con 11 cajas —hay inventario de sobra— el comprador lee: "Too big: expected array to have <=10 items".
  test('once cajas en un pedido: debería poderse pagar o explicarse en español', async ({ page }) => {
    const who = customer('oncecajas');
    const flavors = [lata('detox').id, lata('pink-cloud').id, lata('sunset').id];
    await seedCart(page, { bundles: Array.from({ length: 11 }, (_, i) => ({ bundleId: sixPack().id, picks: [{ variantId: flavors[i % 3], qty: 6 }] })) });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(11);
    await fillCheckout(page, who);
    const answered = page.waitForResponse((res) => res.url() === `${API_ORIGIN}/api/checkout` && res.request().method() === 'POST');
    await c.submit.click();
    const res = await answered;
    // O el pedido se crea, o el aviso se entiende.
    if (res.status() !== 201) {
      await expect(c.error).toBeVisible();
      await expect(c.error).not.toHaveText(/too big|expected|array|items/i, { timeout: 2000 });
    }
  });
});

test.describe('errores de conexión con el servidor de pagos', () => {
  test('sin conexión: el carrito se conserva y el botón vuelve a estar listo', async ({ page }) => {
    const v = lata('detox');
    const items = [{ variantId: v.id, qty: 2 }];
    const { who, c } = await readyToPay(page, 'sinred', items);
    await page.route(`${API_ORIGIN}/api/checkout`, (route) => route.abort('connectionrefused'));

    await c.submit.click();
    await expect(c.error).toBeVisible();
    await expectRecoverable(page, items);
    expect(await db.ordersByEmail(who.email)).toHaveLength(0);

    // Vuelve la conexión: el mismo formulario funciona.
    await page.unroute(`${API_ORIGIN}/api/checkout`);
    await goToPayment(page);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (medio-bajo): si el backend no responde (caída de Railway, sin internet),
  // el comprador ve el texto técnico del navegador, en inglés: "Failed to fetch".
  // src/pages/carrito.astro, líneas 324-325: `errorBox.textContent = err instanceof Error ? err.message : …`
  // muestra el mensaje de cualquier excepción, no solo los que redacta el servidor.
  test('sin conexión: el mensaje debería ser claro y en español', async ({ page }) => {
    const { c } = await readyToPay(page, 'sinredmsg', [{ variantId: lata('detox').id, qty: 1 }]);
    await page.route(`${API_ORIGIN}/api/checkout`, (route) => route.abort('connectionrefused'));
    await c.submit.click();
    await expect(c.error).toBeVisible();
    await expect(c.error).not.toHaveText(/failed to fetch|networkerror|load failed/i, { timeout: 2000 });
    await expect(c.error).toHaveText(/No (se pudo|pudimos)|Intenta|conexión/i, { timeout: 2000 });
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (medio-bajo): si responde algo que no es JSON (la página de error 502/503 de un
  // proxy o de la plataforma), el comprador ve el error de análisis del navegador:
  // "Unexpected token '<', "<!doctype "... is not valid JSON". Mismo origen: carrito.astro, líneas 319-325
  // (`await res.json()` lanza antes de mirar `res.ok` y el catch muestra ese mensaje tal cual).
  test('respuesta de error que no es JSON: el mensaje debería ser claro y en español', async ({ page }) => {
    const { c } = await readyToPay(page, 'nojson', [{ variantId: lata('detox').id, qty: 1 }]);
    await page.route(`${API_ORIGIN}/api/checkout`, (route) =>
      route.fulfill({
        status: 502,
        contentType: 'text/html',
        headers: { 'Access-Control-Allow-Origin': SITE_ORIGIN },
        body: '<!doctype html><title>502 Bad Gateway</title><h1>Application failed to respond</h1>',
      }),
    );
    await c.submit.click();
    await expect(c.error).toBeVisible();
    await expect(c.error).not.toHaveText(/unexpected token|not valid json|doctype/i, { timeout: 2000 });
    await expect(c.error).toHaveText(/No (se pudo|pudimos)|Intenta/i, { timeout: 2000 });
  });
});
