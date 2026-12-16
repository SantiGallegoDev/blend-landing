// Combos: el six pack se arma sabor por sabor, solo se puede agregar con exactamente 6 latas
// y respeta el stock de cada sabor.
import { DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { lata, sixPack } from '../helpers/shop';
import { cartPage, comboBuilder, cop, expect, expectCartCount, press, storedCart, test } from '../helpers/web';

const FLAVORS = ['Detox', 'Pink Cloud', 'Sunset'];

async function withStock(variantId: string, stock: number, run: () => Promise<void>) {
  const before = await db.stock(variantId);
  await db.setStock(variantId, stock);
  try {
    await run();
  } finally {
    await db.setStock(variantId, before);
  }
}

test.describe('armar el six pack', () => {
  test('la página de combos muestra la caja, sus sabores y su precio', async ({ page }) => {
    await page.goto('/combos');
    const b = comboBuilder(page);
    await expect(b.section.getByRole('heading', { level: 2 })).toHaveText('Six pack Flow.');
    await expect(b.section.locator('li.pack-pick')).toHaveCount(3);
    for (const flavor of FLAVORS) {
      await expect(b.pick(flavor)).toBeVisible();
      await expect(b.count(flavor)).toHaveText('0');
      await expect(b.minus(flavor)).toBeDisabled();
      await expect(b.plus(flavor)).toBeEnabled();
    }
    // Las bebidas de Cold Coffee no entran en esta caja.
    await expect(b.section.locator('li.pack-pick', { hasText: /Latte|Americano/ })).toHaveCount(0);
    await expect(b.total).toHaveText(cop(sixPack().price));
    await expect(b.left).toHaveText('Elige 6 latas.');
    await expect(b.add).toBeDisabled();
    await expect(b.add).toHaveText('Agregar combo al carrito');
  });

  test('exactamente 6 latas: ni menos (no deja agregar) ni más (no deja sumar)', async ({ page }) => {
    await page.goto('/combos');
    const b = comboBuilder(page);

    await press(b.plus('Detox'), 4);
    await expect(b.count('Detox')).toHaveText('4');
    await expect(b.left).toHaveText('Te faltan 2 latas.');
    await expect(b.add).toBeDisabled();

    await b.plus('Pink Cloud').click();
    await expect(b.left).toHaveText('Te falta 1 lata.');
    await expect(b.add).toBeDisabled();

    await b.plus('Sunset').click();
    await expect(b.left).toHaveText('Tu combo está completo.');
    await expect(b.add).toBeEnabled();
    // Con la caja llena no se puede sumar ningún sabor.
    for (const flavor of FLAVORS) await expect(b.plus(flavor)).toBeDisabled();

    // Quitar una vuelve a bloquear el botón y a permitir sumar.
    await b.minus('Detox').click();
    await expect(b.count('Detox')).toHaveText('3');
    await expect(b.left).toHaveText('Te falta 1 lata.');
    await expect(b.add).toBeDisabled();
    for (const flavor of FLAVORS) await expect(b.plus(flavor)).toBeEnabled();

    // Nada llegó al carrito mientras tanto.
    expect(await storedCart(page)).toEqual({ items: [], bundles: [] });
    await expectCartCount(page, 0);
  });

  test('la caja completa va al carrito con los sabores elegidos', async ({ page }) => {
    const combo = sixPack();
    await page.goto('/combos');
    const b = comboBuilder(page);
    await press(b.plus('Detox'), 4);
    await b.plus('Pink Cloud').click();
    await b.plus('Sunset').click();
    await b.add.click();

    await expect(b.added).toBeVisible();
    await expect(b.added).toContainText('Tu combo quedó en el carrito.');
    await expectCartCount(page, 1);
    // El armador queda listo para otra caja.
    for (const flavor of FLAVORS) await expect(b.count(flavor)).toHaveText('0');
    await expect(b.left).toHaveText('Elige 6 latas.');
    await expect(b.add).toBeDisabled();

    const cart = await storedCart(page);
    expect(cart.items).toEqual([]);
    expect(cart.bundles).toHaveLength(1);
    expect(cart.bundles[0]).toMatchObject({
      bundleId: combo.id,
      picks: [
        { variantId: lata('detox').id, qty: 4 },
        { variantId: lata('pink-cloud').id, qty: 1 },
        { variantId: lata('sunset').id, qty: 1 },
      ],
    });

    await b.added.getByRole('link', { name: 'Ver carrito' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line('Six pack Flow')).toContainText('4 × Detox, 1 × Pink Cloud, 1 × Sunset');
    await expect(c.line('Six pack Flow').locator('.price')).toHaveText(cop(combo.price));
    await expect(c.subtotal).toHaveText(cop(combo.price));
    await expect(c.fee).toHaveText(cop(DELIVERY_FEE));
    await expect(c.total).toHaveText(cop(combo.price + DELIVERY_FEE));
  });

  test('seis latas de un solo sabor también son una caja; el aviso se quita al empezar otra', async ({ page }) => {
    await page.goto('/combos');
    const b = comboBuilder(page);
    await press(b.plus('Sunset'), 6);
    await expect(b.left).toHaveText('Tu combo está completo.');
    await expect(b.plus('Sunset')).toBeDisabled();
    await b.add.click();
    await expect(b.added).toBeVisible();
    expect((await storedCart(page)).bundles[0].picks).toEqual([{ variantId: lata('sunset').id, qty: 6 }]);

    await b.plus('Detox').click();
    await expect(b.added).toBeHidden();
    await expect(b.left).toHaveText('Te faltan 5 latas.');
  });

  test('dos cajas son dos líneas del carrito y se quitan por separado', async ({ page }) => {
    await page.goto('/combos');
    const b = comboBuilder(page);
    await press(b.plus('Detox'), 6);
    await b.add.click();
    await expectCartCount(page, 1);
    await press(b.plus('Pink Cloud'), 3);
    await press(b.plus('Sunset'), 3);
    await b.add.click();
    await expectCartCount(page, 2);

    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(2);
    await expect(c.subtotal).toHaveText(cop(2 * sixPack().price));
    // Una sola tarifa de domicilio para todo el pedido.
    await expect(c.total).toHaveText(cop(2 * sixPack().price + DELIVERY_FEE));

    await c.lines.filter({ hasText: '6 × Detox' }).getByRole('button', { name: 'Quitar' }).click();
    await expect(c.lines).toHaveCount(1);
    await expect(c.lines.first()).toContainText('3 × Pink Cloud, 3 × Sunset');
    await expect(c.subtotal).toHaveText(cop(sixPack().price));
    await expectCartCount(page, 1);
  });

  test('el armador del inicio funciona igual y enlaza a todos los combos', async ({ page }) => {
    await page.goto('/');
    const b = comboBuilder(page);
    await expect(b.section.getByRole('link', { name: 'Ver todos los combos' })).toHaveAttribute('href', '/combos');
    await expect(b.add).toBeDisabled();
    await press(b.plus('Pink Cloud'), 6);
    await expect(b.add).toBeEnabled();
    await b.add.click();
    await expectCartCount(page, 1);
    expect((await storedCart(page)).bundles[0]).toMatchObject({ bundleId: sixPack().id, picks: [{ variantId: lata('pink-cloud').id, qty: 6 }] });
  });
});

test.describe('six pack y stock', () => {
  test('sabor con pocas latas: no deja pasar de las que hay', async ({ page }) => {
    const v = lata('detox');
    await withStock(v.id, 2, async () => {
      await page.goto('/combos');
      const b = comboBuilder(page);
      await press(b.plus('Detox'), 2);
      await expect(b.count('Detox')).toHaveText('2');
      await expect(b.plus('Detox')).toBeDisabled();
      await expect(b.left).toHaveText('Te faltan 4 latas.');
      // El resto de la caja se completa con otros sabores.
      await press(b.plus('Sunset'), 4);
      await expect(b.left).toHaveText('Tu combo está completo.');
      await expect(b.add).toBeEnabled();
    });
  });

  test('sabor agotado: se marca y no se puede elegir', async ({ page }) => {
    const v = lata('pink-cloud');
    await withStock(v.id, 0, async () => {
      await page.goto('/combos');
      const b = comboBuilder(page);
      await expect(b.pick('Pink Cloud').locator('.pack-out')).toBeVisible();
      await expect(b.pick('Pink Cloud').locator('.pack-out')).toHaveText('Agotado');
      await expect(b.pick('Pink Cloud')).toHaveClass(/is-soldout/);
      await expect(b.plus('Pink Cloud')).toBeDisabled();
      // Los demás sabores siguen disponibles.
      await expect(b.pick('Detox').locator('.pack-out')).toBeHidden();
      await press(b.plus('Detox'), 6);
      await expect(b.add).toBeEnabled();
    });
  });
});
