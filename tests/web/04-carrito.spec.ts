// Carrito: líneas, cantidades, quitar, totales, domicilio, persistencia y carrito vacío.
// El carrito vive en el navegador (localStorage `blend.cart.v1`); el total real lo calcula el servidor al pagar.
import { DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { lata, litro, seed, sixPack } from '../helpers/shop';
import { CART_KEY, cartPage, cop, expect, expectCartCount, parseCop, seedCart, storedCart, test, watchPage } from '../helpers/web';

test.describe('carrito vacío', () => {
  test('sin productos: lo dice y ofrece dónde seguir', async ({ page }) => {
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.empty).toBeVisible();
    await expect(c.empty).toContainText('Tu carrito está vacío.');
    await expect(c.grid).toBeHidden();
    await expect(c.submit).toBeHidden();
    await expectCartCount(page, 0);

    await expect(c.empty.getByRole('link', { name: 'Ver e-books' })).toHaveAttribute('href', '/digital');
    await c.empty.getByRole('link', { name: 'Ver bebidas' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas`);
  });

  test('un carrito dañado o con productos que ya no existen no rompe la página', async ({ page }) => {
    const watch = watchPage(page);
    await page.goto('/robots.txt');
    await page.evaluate((key) => localStorage.setItem(key, '{esto no es json'), CART_KEY);
    await page.goto('/carrito');
    await expect(cartPage(page).empty).toBeVisible();

    // Un producto retirado del catálogo desaparece del carrito; lo demás se conserva.
    await seedCart(page, {
      items: [
        { variantId: '11111111-2222-4333-8444-555555555555', qty: 2 },
        { variantId: lata('detox').id, qty: 1 },
      ],
      bundles: [{ bundleId: '11111111-2222-4333-8444-555555555555', picks: [{ variantId: lata('detox').id, qty: 6 }] }],
    });
    await page.reload();
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line('Detox')).toBeVisible();
    await expect(c.subtotal).toHaveText(cop(lata('detox').price));
    expect(watch.pageErrors).toEqual([]);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (leve): el carrito descarta en pantalla lo que ya no está en el catálogo
  // (src/pages/carrito.astro, función clean, líneas 197-207) pero nunca lo borra del almacenamiento,
  // y el indicador de la barra cuenta lo almacenado (src/scripts/cart.ts, cartCount, líneas 60-62).
  // Resultado: carrito "vacío" con un número en el ícono, en todas las páginas, hasta la próxima compra.
  test('un producto retirado del catálogo no debería seguir contando en el indicador del carrito', async ({ page }) => {
    await seedCart(page, { items: [{ variantId: '11111111-2222-4333-8444-555555555555', qty: 2 }] });
    await page.goto('/carrito');
    await expect(cartPage(page).empty).toBeVisible();
    await expect(page.locator('[data-cart-count]')).toBeHidden({ timeout: 2000 });
  });
});

test.describe('carrito con productos', () => {
  test('muestra cada línea con su presentación, cantidad y precio, y suma bien', async ({ page }) => {
    const detox = lata('detox');
    const sunset = litro('sunset');
    const latte = lata('latte-ice');
    const combo = sixPack();
    await seedCart(page, {
      items: [
        { variantId: detox.id, qty: 2 },
        { variantId: sunset.id, qty: 1 },
        { variantId: latte.id, qty: 3 },
      ],
      bundles: [{ bundleId: combo.id, picks: [{ variantId: detox.id, qty: 2 }, { variantId: lata('pink-cloud').id, qty: 4 }] }],
    });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.empty).toBeHidden();
    await expect(c.lines).toHaveCount(4);

    await expect(c.line('Detox')).toContainText('Lata 330 ml');
    await expect(c.line('Detox').locator('.qty span')).toHaveText('2');
    await expect(c.line('Detox').locator('.price')).toHaveText(cop(2 * detox.price));
    await expect(c.line('Detox').getByRole('link', { name: 'Detox' })).toHaveAttribute('href', '/bebidas/detox');

    await expect(c.line('Sunset')).toContainText('1 litro');
    await expect(c.line('Sunset').locator('.price')).toHaveText(cop(sunset.price));
    await expect(c.line('Latte Ice').locator('.qty span')).toHaveText('3');
    await expect(c.line('Latte Ice').locator('.price')).toHaveText(cop(3 * latte.price));
    await expect(c.line('Six pack Flow')).toContainText('2 × Detox, 4 × Pink Cloud');
    await expect(c.line('Six pack Flow').locator('.price')).toHaveText(cop(combo.price));
    // Cada línea de bebida trae su foto.
    await expect(c.lines.locator('img.thumb')).toHaveCount(4);

    const subtotal = 2 * detox.price + sunset.price + 3 * latte.price + combo.price;
    await expect(c.subtotal).toHaveText(cop(subtotal));
    await expect(c.feeRow).toBeVisible();
    await expect(c.fee).toHaveText(cop(DELIVERY_FEE));
    await expect(c.total).toHaveText(cop(subtotal + DELIVERY_FEE));
    // El contador cuenta unidades sueltas y cajas: 2 + 1 + 3 + 1.
    await expectCartCount(page, 7);

    // El total en pantalla es la suma de lo que se ve.
    const prices = await c.lines.locator('.price').allTextContents();
    expect(prices.map(parseCop).reduce((a, b) => a + b, 0)).toBe(parseCop(await c.subtotal.textContent()));
    expect(parseCop(await c.subtotal.textContent()) + parseCop(await c.fee.textContent())).toBe(parseCop(await c.total.textContent()));
  });

  test('cambiar cantidades recalcula la línea, los totales y el contador', async ({ page }) => {
    const detox = lata('detox');
    const pink = litro('pink-cloud');
    await seedCart(page, { items: [{ variantId: detox.id, qty: 1 }, { variantId: pink.id, qty: 2 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const line = c.line('Detox');

    await line.getByRole('button', { name: 'Agregar uno' }).click();
    await line.getByRole('button', { name: 'Agregar uno' }).click();
    await expect(line.locator('.qty span')).toHaveText('3');
    await expect(line.locator('.price')).toHaveText(cop(3 * detox.price));
    await expect(c.subtotal).toHaveText(cop(3 * detox.price + 2 * pink.price));
    await expect(c.total).toHaveText(cop(3 * detox.price + 2 * pink.price + DELIVERY_FEE));
    await expectCartCount(page, 5);
    expect((await storedCart(page)).items).toEqual([{ variantId: detox.id, qty: 3 }, { variantId: pink.id, qty: 2 }]);

    await line.getByRole('button', { name: 'Quitar uno' }).click();
    await expect(line.locator('.qty span')).toHaveText('2');
    await expect(c.subtotal).toHaveText(cop(2 * detox.price + 2 * pink.price));
    await expectCartCount(page, 4);
  });

  test('bajar a cero o pulsar "Quitar" saca la línea; al quitar la última queda vacío', async ({ page }) => {
    const detox = lata('detox');
    const sunset = lata('sunset');
    await seedCart(page, {
      items: [{ variantId: detox.id, qty: 1 }, { variantId: sunset.id, qty: 4 }],
      bundles: [{ bundleId: sixPack().id, picks: [{ variantId: detox.id, qty: 6 }] }],
    });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(3);

    // De 1 a 0 con el botón de restar.
    await c.line('Detox').getByRole('button', { name: 'Quitar uno' }).click();
    await expect(c.lines).toHaveCount(2);
    await expect(c.line('Detox')).toHaveCount(0);
    await expect(c.subtotal).toHaveText(cop(4 * sunset.price + sixPack().price));

    // "Quitar" saca la línea entera, sin importar la cantidad.
    await c.line('Sunset').getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(c.lines).toHaveCount(1);
    await expect(c.subtotal).toHaveText(cop(sixPack().price));
    await expectCartCount(page, 1);

    await c.line('Six pack Flow').getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(c.empty).toBeVisible();
    await expect(c.grid).toBeHidden();
    await expectCartCount(page, 0);
    expect(await storedCart(page)).toEqual({ items: [], bundles: [] });
  });

  test('el carrito sobrevive a recargar y se comparte entre pestañas', async ({ page, context }) => {
    const detox = lata('detox');
    await page.goto('/bebidas/detox');
    await page.locator('[data-add]').click();
    await expectCartCount(page, 1);
    await page.goto('/carrito');
    const c = cartPage(page);
    await c.line('Detox').getByRole('button', { name: 'Agregar uno' }).click();
    await expect(c.line('Detox').locator('.qty span')).toHaveText('2');

    await page.reload();
    await expect(c.line('Detox').locator('.qty span')).toHaveText('2');
    await expect(c.total).toHaveText(cop(2 * detox.price + DELIVERY_FEE));
    await expectCartCount(page, 2);

    // Otra pestaña ve lo mismo, y lo que cambie allí se refleja aquí sin recargar.
    const other = await context.newPage();
    await other.goto('/carrito');
    const o = cartPage(other);
    await expect(o.line('Detox').locator('.qty span')).toHaveText('2');
    await o.line('Detox').getByRole('button', { name: 'Agregar uno' }).click();
    await expect(c.line('Detox').locator('.qty span')).toHaveText('3');
    await expectCartCount(page, 3);
    await o.line('Detox').getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(c.empty).toBeVisible();
    await other.close();
  });

  test('tope de 50 unidades por línea', async ({ page }) => {
    const detox = lata('detox');
    await seedCart(page, { items: [{ variantId: detox.id, qty: 49 }] });
    await page.goto('/carrito');
    const line = cartPage(page).line('Detox');
    await line.getByRole('button', { name: 'Agregar uno' }).click();
    await expect(line.locator('.qty span')).toHaveText('50');
    await line.getByRole('button', { name: 'Agregar uno' }).click();
    await line.getByRole('button', { name: 'Agregar uno' }).click();
    await expect(line.locator('.qty span')).toHaveText('50');
    expect((await storedCart(page)).items).toEqual([{ variantId: detox.id, qty: 50 }]);
  });

  test('el enlace de WhatsApp lleva el pedido armado', async ({ page }) => {
    await seedCart(page, {
      items: [{ variantId: lata('detox').id, qty: 2 }],
      bundles: [{ bundleId: sixPack().id, picks: [{ variantId: lata('sunset').id, qty: 6 }] }],
    });
    await page.goto('/carrito');
    const link = cartPage(page).form.locator('a[data-wa]');
    await expect(link).toHaveAttribute('href', /^https:\/\/wa\.me\/573113667282\?text=/);
    const text = new URL((await link.getAttribute('href'))!).searchParams.get('text')!;
    expect(text).toContain('Hola Blend, quiero hacer este pedido:');
    expect(text).toContain('· 2 × Detox (Lata 330 ml)');
    expect(text).toContain('· Six pack Flow: 6 Sunset');
    await expect(link).toHaveAttribute('target', '_blank');
  });
});

test.describe('domicilio', () => {
  test('con bebidas se cobra el domicilio y se pide municipio y dirección', async ({ page }) => {
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.feeRow).toBeVisible();
    await expect(c.fee).toHaveText(cop(DELIVERY_FEE));
    await expect(c.delivery).toBeVisible();
    await expect(c.city).toHaveAttribute('required', '');
    await expect(c.address).toHaveAttribute('required', '');
    await expect(c.digitalNote).toBeHidden();
    // Dónde se entrega, cuánto vale el domicilio y cuándo llega: lo mismo que dice el resto de la tienda.
    await expect(c.delivery).toContainText('Entregamos en todo el Quindío.');
    await expect(c.delivery).toContainText(new RegExp(`Domicilio ${cop(DELIVERY_FEE).source} por pedido`));
    await expect(c.delivery).toContainText('Después de pagar te escribimos por WhatsApp para acordar la hora.');
  });

  test('el selector trae los municipios del Quindío y la tarifa es la misma en todos', async ({ page }) => {
    const detox = lata('detox');
    await seedCart(page, { items: [{ variantId: detox.id, qty: 2 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const options = await c.city.locator('option').allTextContents();
    expect(options).toEqual(['Elige tu municipio', ...seed().delivery.cities]);
    expect(seed().delivery.cities).toHaveLength(12);
    // Ningún municipio viene elegido de antemano.
    await expect(c.city).toHaveValue('');
    await expect(c.city.locator('option').first()).toBeDisabled();

    for (const city of ['Armenia', 'Salento', 'Génova']) {
      await c.city.selectOption(city);
      await expect(c.city).toHaveValue(city);
      await expect(c.fee).toHaveText(cop(DELIVERY_FEE));
      await expect(c.total).toHaveText(cop(2 * detox.price + DELIVERY_FEE));
    }
  });

  test('solo e-book: sin domicilio ni dirección, y sin selector de cantidad', async ({ page }) => {
    const ebook = seed().ebook;
    await seedCart(page, { items: [{ variantId: ebook.variantId, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line(ebook.name)).toContainText('PDF');
    await expect(c.line(ebook.name).locator('.qty')).toHaveCount(0);
    await expect(c.line(ebook.name).getByRole('link', { name: ebook.name })).toHaveAttribute('href', `/digital/${ebook.slug}`);
    await expect(c.feeRow).toBeHidden();
    await expect(c.delivery).toBeHidden();
    await expect(c.digitalNote).toBeVisible();
    await expect(c.digitalNote).toHaveText('Los e-books llegan a tu correo apenas se confirma el pago.');
    await expect(c.subtotal).toHaveText(cop(ebook.price));
    await expect(c.total).toHaveText(cop(ebook.price));
    await expect(c.city).not.toHaveAttribute('required');
  });

  test('al sumar una bebida a un e-book aparece el domicilio, y al quitarla desaparece', async ({ page }) => {
    const ebook = seed().ebook;
    const detox = lata('detox');
    await seedCart(page, { items: [{ variantId: ebook.variantId, qty: 1 }, { variantId: detox.id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.feeRow).toBeVisible();
    await expect(c.delivery).toBeVisible();
    await expect(c.digitalNote).toBeVisible();
    await expect(c.total).toHaveText(cop(ebook.price + detox.price + DELIVERY_FEE));

    await c.line('Detox').getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(c.feeRow).toBeHidden();
    await expect(c.delivery).toBeHidden();
    await expect(c.total).toHaveText(cop(ebook.price));
  });
});

test.describe('carrito y stock', () => {
  test('avisa si una cantidad supera lo que queda', async ({ page }) => {
    const v = lata('sunset');
    const before = await db.stock(v.id);
    await db.setStock(v.id, 2);
    try {
      await seedCart(page, { items: [{ variantId: v.id, qty: 5 }, { variantId: lata('detox').id, qty: 1 }] });
      await page.goto('/carrito');
      const c = cartPage(page);
      await expect(c.stockNote).toBeVisible();
      await expect(c.stockNote).toHaveText('Sunset (Lata 330 ml): quedan 2.');

      // Al ajustar la cantidad el aviso se va.
      const minus = c.line('Sunset').getByRole('button', { name: 'Quitar uno' });
      await minus.click();
      await minus.click();
      await expect(c.stockNote).toBeVisible();
      await minus.click();
      await expect(c.line('Sunset').locator('.qty span')).toHaveText('2');
      await expect(c.stockNote).toBeHidden();
    } finally {
      await db.setStock(v.id, before);
    }
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (leve): /api/stock publica el inventario con tope de 20 "para no revelar el
  // inventario real" (backend/src/lib/catalog-public.ts, líneas 112-121), pero el carrito trata ese tope
  // como la existencia exacta (src/pages/carrito.astro, líneas 267-271). Con 40 unidades en inventario,
  // pedir 21 muestra "Detox: quedan 20.", que es falso: el servidor sí acepta ese pedido.
  test('con inventario de sobra, pedir más de 20 no debería decir que "quedan 20"', async ({ page }) => {
    const v = lata('detox');
    const before = await db.stock(v.id);
    await db.setStock(v.id, 40);
    try {
      await seedCart(page, { items: [{ variantId: v.id, qty: 21 }] });
      const stockLoaded = page.waitForResponse((res) => res.url().endsWith('/api/stock') && res.ok());
      await page.goto('/carrito');
      await stockLoaded;
      const c = cartPage(page);
      await expect(c.line('Detox').locator('.qty span')).toHaveText('21');
      await expect(c.stockNote).toBeHidden({ timeout: 3000 });
    } finally {
      await db.setStock(v.id, before);
    }
  });
});
