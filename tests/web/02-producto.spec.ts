// Ficha de una bebida: presentaciones, cantidad, agregar al carrito, contador del carrito
// y stock en vivo (lo que el panel tenga en inventario manda sobre lo que se puede pedir).
import { SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { lata, litro, seed, sixPack } from '../helpers/shop';
import { cartPage, cop, expect, expectCartCount, press, productPage, storedCart, test } from '../helpers/web';

// Cambia el stock de unas variantes durante una prueba y lo deja como estaba.
async function withStock(changes: [variantId: string, stock: number][], run: () => Promise<void>) {
  const before = await Promise.all(changes.map(async ([id]) => [id, await db.stock(id)] as const));
  for (const [id, stock] of changes) await db.setStock(id, stock);
  try {
    await run();
  } finally {
    for (const [id, stock] of before) await db.setStock(id, stock);
  }
}

const DRINKS: [slug: string, name: string][] = [
  ['detox', 'Detox'],
  ['pink-cloud', 'Pink Cloud'],
  ['sunset', 'Sunset'],
  ['latte-ice', 'Latte Ice'],
  ['americano-ice', 'Americano Ice'],
];

test.describe('catálogo de bebidas', () => {
  test('los precios publicados son los del catálogo del panel, en todas las páginas', async ({ page }) => {
    // Tarjetas del catálogo.
    await page.goto('/bebidas');
    const grid = page.locator('#todas');
    for (const [slug, name] of DRINKS) {
      await expect(grid.locator('.drink-card', { hasText: name }).locator('.price'), name).toHaveText(cop(lata(slug).price));
    }
    // Tabla de la línea Flow: lata, six pack y litro.
    const flow = page.locator('.cat-line', { hasText: 'Flow' }).first();
    await expect(flow).toContainText(cop(lata('detox').price));
    await expect(flow).toContainText(cop(sixPack().price));
    await expect(flow).toContainText(cop(litro('detox').price));

    // Ficha y datos estructurados de cada bebida.
    for (const [slug, name] of DRINKS) {
      await page.goto(`/bebidas/${slug}`);
      await expect(productPage(page).price, name).toHaveText(cop(lata(slug).price));
      const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!);
      expect(ld).toMatchObject({ '@type': 'Product', name, offers: { price: lata(slug).price, priceCurrency: 'COP', availability: 'https://schema.org/InStock' } });
    }

    // Combos, e-books y preguntas frecuentes.
    await page.goto('/combos');
    await expect(page.locator('#six-pack-flow [data-pack-total]')).toHaveText(cop(sixPack().price));
    await page.goto('/digital');
    await expect(page.locator('.ebook-card').first()).toContainText(cop(seed().ebook.price));
    await page.goto('/ayuda');
    const faq = page.locator('main');
    for (const price of [lata('detox').price, sixPack().price, litro('detox').price, lata('latte-ice').price]) await expect(faq).toContainText(cop(price));
  });

  test('el filtro por línea muestra solo las bebidas de esa línea', async ({ page }) => {
    await page.goto('/bebidas');
    const grid = page.locator('#todas');
    const filter = grid.getByRole('group', { name: 'Filtrar por línea' });
    const shown = grid.locator('.drink-grid > li:visible');
    await expect(shown).toHaveCount(5);
    await expect(filter.getByRole('button', { name: 'Todas' })).toHaveAttribute('aria-pressed', 'true');

    await filter.getByRole('button', { name: 'Cold Coffee' }).click();
    await expect(shown).toHaveCount(2);
    await expect(shown).toContainText(['Latte Ice', 'Americano Ice']);
    await expect(filter.getByRole('button', { name: 'Cold Coffee' })).toHaveAttribute('aria-pressed', 'true');
    await expect(filter.getByRole('button', { name: 'Todas' })).toHaveAttribute('aria-pressed', 'false');
    await expect(grid.locator('[data-filter-status]')).toHaveText('2 bebidas');

    await filter.getByRole('button', { name: 'Flow' }).click();
    await expect(shown).toHaveCount(3);
    await expect(shown).toContainText(['Detox', 'Pink Cloud', 'Sunset']);

    await filter.getByRole('button', { name: 'Todas' }).click();
    await expect(shown).toHaveCount(5);
  });
});

test.describe('ficha de bebida', () => {
  test('presentaciones de una bebida Flow: lata, six pack y litro, cada una con su precio', async ({ page }) => {
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Detox');
    await expect(p.box.locator('label.format')).toHaveCount(3);

    // La lata viene elegida.
    await expect(p.radio('lata')).toBeChecked();
    await expect(p.price).toHaveText(cop(lata('detox').price));
    await expect(p.format('Lata')).toContainText('330 ml');
    await expect(p.format('Lata')).toContainText(cop(10000));

    await p.format('1 litro').click();
    await expect(p.radio('litro')).toBeChecked();
    await expect(p.radio('lata')).not.toBeChecked();
    await expect(p.price).toHaveText(cop(litro('detox').price));

    await p.format('Six pack').click();
    await expect(p.radio('six')).toBeChecked();
    await expect(p.price).toHaveText(cop(sixPack().price));
    await expect(p.format('Six pack')).toContainText(/\$\s?7\.000 por lata/);
    // El six pack de la ficha invita a combinar sabores en /combos.
    await expect(p.box.getByRole('link', { name: 'Combinar sabores' })).toHaveAttribute('href', '/combos#six-pack-flow');
  });

  test('la cantidad multiplica el precio y no baja de 1', async ({ page }) => {
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expect(p.qty).toHaveText('1');
    await p.minus.click();
    await expect(p.qty).toHaveText('1');

    await press(p.plus, 2);
    await expect(p.qty).toHaveText('3');
    await expect(p.price).toHaveText(/\$\s?30\.000 · 3 × \$\s?10\.000/);

    // Al cambiar de presentación se conserva la cantidad y cambia el precio.
    await p.format('1 litro').click();
    await expect(p.price).toHaveText(/\$\s?75\.000 · 3 × \$\s?25\.000/);
    await press(p.minus, 2);
    await expect(p.qty).toHaveText('1');
    await expect(p.price).toHaveText(cop(25000));
  });

  test('agregar al carrito: confirma, actualiza el contador y no saca de la página', async ({ page }) => {
    const v = lata('detox');
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expectCartCount(page, 0);

    await p.plus.click();
    await p.add.click();
    await expect(p.add).toHaveText('Agregado');
    await expect(p.added).toBeVisible();
    await expect(p.added).toContainText('Listo, quedó en tu carrito.');
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/detox`);
    await expectCartCount(page, 2);
    expect(await storedCart(page)).toEqual({ items: [{ variantId: v.id, qty: 2 }], bundles: [] });
    // El botón vuelve a su texto para seguir agregando.
    await expect(p.add).toHaveText('Agregar al carrito');

    // Agregar otra vez suma a la misma línea.
    await p.add.click();
    await expectCartCount(page, 4);
    expect((await storedCart(page)).items).toEqual([{ variantId: v.id, qty: 4 }]);

    await p.added.getByRole('link', { name: 'Ver carrito' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line('Detox')).toContainText('Lata 330 ml');
    await expect(c.line('Detox').locator('.qty span')).toHaveText('4');
    await expect(c.line('Detox').locator('.price')).toHaveText(cop(4 * v.price));
  });

  test('cada presentación agrega lo suyo: litro como producto y six pack como caja de ese sabor', async ({ page }) => {
    const can = lata('sunset');
    const liter = litro('sunset');
    await page.goto('/bebidas/sunset');
    const p = productPage(page);

    await p.format('1 litro').click();
    await p.add.click();
    await expectCartCount(page, 1);
    expect(await storedCart(page)).toEqual({ items: [{ variantId: liter.id, qty: 1 }], bundles: [] });

    // Dos six pack = dos cajas, cada una con 6 latas de este sabor.
    await p.format('Six pack').click();
    await p.plus.click();
    await p.add.click();
    await expectCartCount(page, 3);
    const cart = await storedCart(page);
    expect(cart.items).toEqual([{ variantId: liter.id, qty: 1 }]);
    expect(cart.bundles.map((b) => ({ bundleId: b.bundleId, picks: b.picks }))).toEqual([
      { bundleId: sixPack().id, picks: [{ variantId: can.id, qty: 6 }] },
      { bundleId: sixPack().id, picks: [{ variantId: can.id, qty: 6 }] },
    ]);
    expect(new Set(cart.bundles.map((b) => b.key)).size).toBe(2);

    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(3);
    await expect(c.line('Six pack Flow').first()).toContainText('6× Sunset');
    await expect(c.subtotal).toHaveText(cop(liter.price + 2 * sixPack().price));
  });

  test('bebida con una sola presentación (Cold Coffee): sin selector y con su precio', async ({ page }) => {
    const v = lata('latte-ice');
    await page.goto('/bebidas/latte-ice');
    const p = productPage(page);
    await expect(p.box.locator('label.format')).toHaveCount(0);
    await expect(p.price).toHaveText(cop(v.price));
    await p.add.click();
    await expectCartCount(page, 1);
    expect(await storedCart(page)).toEqual({ items: [{ variantId: v.id, qty: 1 }], bundles: [] });
  });

  test('el contador del carrito acompaña en todas las páginas y lleva al carrito', async ({ page }) => {
    await page.goto('/bebidas/pink-cloud');
    const p = productPage(page);
    await press(p.plus, 2);
    await p.add.click();
    await expectCartCount(page, 3);

    for (const path of ['/', '/combos', '/digital', '/ayuda']) {
      await page.goto(path);
      await expectCartCount(page, 3);
    }
    await page.locator('[data-cart-link]').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    await expect(cartPage(page).line('Pink Cloud').locator('.qty span')).toHaveText('3');
  });

  test('con teclado: se cambia de presentación con las flechas y se agrega con Enter', async ({ page }) => {
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await p.radio('lata').focus();
    await page.keyboard.press('ArrowDown');
    await expect(p.radio('six')).toBeChecked();
    await expect(p.price).toHaveText(cop(sixPack().price));
    await page.keyboard.press('ArrowDown');
    await expect(p.radio('litro')).toBeChecked();
    await expect(p.price).toHaveText(cop(litro('detox').price));

    await p.plus.focus();
    await page.keyboard.press('Enter');
    await expect(p.qty).toHaveText('2');
    await p.add.focus();
    await page.keyboard.press('Enter');
    await expectCartCount(page, 2);
    expect((await storedCart(page)).items).toEqual([{ variantId: litro('detox').id, qty: 2 }]);
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/detox`);
  });

  test('si la consulta de stock falla, la ficha sigue vendiendo', async ({ page }) => {
    await page.route('**/api/stock', (route) => route.abort());
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expect(p.add).toHaveText('Agregar al carrito');
    await p.add.click();
    await expectCartCount(page, 1);
  });
});

test.describe('stock en vivo', () => {
  test('lata agotada: se marca, deja de poder elegirse y la ficha pasa a la presentación disponible', async ({ page }) => {
    const can = lata('sunset');
    const liter = litro('sunset');
    await withStock([[can.id, 0]], async () => {
      await page.goto('/bebidas/sunset');
      const p = productPage(page);
      // La etiqueta "Agotado" de cada presentación existe siempre en la página: lo que cambia es si se ve.
      const soldOut = (label: string) => p.format(label).locator('.format-out');
      await expect(p.radio('lata')).toBeDisabled();
      await expect(soldOut('Lata')).toBeVisible();
      await expect(soldOut('Lata')).toHaveText('Agotado');
      // Sin latas tampoco hay six pack de este sabor.
      await expect(p.radio('six')).toBeDisabled();
      await expect(soldOut('Six pack')).toBeVisible();
      await expect(p.radio('litro')).toBeEnabled();
      await expect(soldOut('1 litro')).toBeHidden();
      await expect(p.radio('litro')).toBeChecked();
      await expect(p.price).toHaveText(cop(liter.price));

      // Pulsar la presentación agotada no la elige.
      await p.format('Lata').click({ force: true });
      await expect(p.radio('lata')).not.toBeChecked();
      await expect(p.radio('litro')).toBeChecked();

      await p.add.click();
      await expectCartCount(page, 1);
      expect((await storedCart(page)).items).toEqual([{ variantId: liter.id, qty: 1 }]);
    });
    expect(await db.stock(can.id)).toBeGreaterThan(0);
  });

  test('bebida agotada del todo: el botón dice "Agotado" y no agrega nada', async ({ page }) => {
    const v = lata('americano-ice');
    await withStock([[v.id, 0]], async () => {
      await page.goto('/bebidas/americano-ice');
      const p = productPage(page);
      await expect(p.add).toHaveText('Agotado');
      await expect(p.add).toHaveAttribute('aria-disabled');
      await expect(p.add).toHaveClass(/is-soldout/);
      await expect(p.plus).toBeDisabled();

      // Ni con el ratón (el botón no recibe clics) ni con el teclado.
      await p.add.click({ force: true });
      await p.add.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/americano-ice`);
      await expectCartCount(page, 0);
      expect(await storedCart(page)).toEqual({ items: [], bundles: [] });
      await expect(p.added).toBeHidden();
    });
  });

  test('todas las presentaciones agotadas en una bebida Flow', async ({ page }) => {
    const can = lata('pink-cloud');
    const liter = litro('pink-cloud');
    await withStock([[can.id, 0], [liter.id, 0]], async () => {
      await page.goto('/bebidas/pink-cloud');
      const p = productPage(page);
      for (const value of ['lata', 'six', 'litro'] as const) await expect(p.radio(value)).toBeDisabled();
      await expect(p.box.locator('.format-out:visible')).toHaveCount(3);
      await expect(p.add).toHaveText('Agotado');
      await p.add.click({ force: true });
      await expectCartCount(page, 0);
    });
  });

  test('pocas unidades: avisa cuántas quedan y no deja pedir más', async ({ page }) => {
    const can = lata('pink-cloud');
    await withStock([[can.id, 3]], async () => {
      await page.goto('/bebidas/pink-cloud');
      const p = productPage(page);
      await expect(p.low).toBeVisible();
      await expect(p.low).toHaveText('Quedan 3 latas.');
      await press(p.plus, 2);
      await expect(p.qty).toHaveText('3');
      await expect(p.plus).toBeDisabled();
      // Con 3 latas no se arma un six pack de este sabor.
      await expect(p.radio('six')).toBeDisabled();

      await p.add.click();
      await expectCartCount(page, 3);
      expect((await storedCart(page)).items).toEqual([{ variantId: can.id, qty: 3 }]);
    });
  });

  test('queda una sola: el aviso va en singular', async ({ page }) => {
    const v = lata('latte-ice');
    await withStock([[v.id, 1]], async () => {
      await page.goto('/bebidas/latte-ice');
      const p = productPage(page);
      await expect(p.low).toHaveText('Queda 1 lata.');
      await expect(p.plus).toBeDisabled();
      await expect(p.add).toHaveText('Agregar al carrito');
    });
  });

  test('con stock de sobra no hay avisos y se pueden pedir varias', async ({ page }) => {
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expect(p.add).toHaveText('Agregar al carrito');
    await expect(p.low).toBeHidden();
    await expect(p.box.locator('.format-out:visible')).toHaveCount(0);
    await press(p.plus, 5);
    await expect(p.qty).toHaveText('6');
    await expect(p.plus).toBeEnabled();
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (leve, de texto): el aviso de pocas unidades siempre dice "latas", también
  // cuando la presentación elegida es la de 1 litro (src/pages/bebidas/[slug].astro, línea 483:
  // `low.textContent = max === 1 ? 'Queda 1 lata.' : `Quedan ${max} latas.``).
  test('presentación de 1 litro con pocas unidades: el aviso no debería hablar de latas', async ({ page }) => {
    const liter = litro('detox');
    await withStock([[liter.id, 2]], async () => {
      await page.goto('/bebidas/detox');
      const p = productPage(page);
      await p.format('1 litro').click();
      await expect(p.low).toBeVisible();
      await expect(p.low).toContainText('2');
      await expect(p.low).not.toContainText(/latas?/, { timeout: 2000 });
    });
  });
});
