// La tienda en un teléfono (390×844): menú, ficha, combos, carrito y pago se pueden usar,
// y ninguna página obliga a desplazarse de lado.
import { DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { customer, lata, litro, paidOrder, seed, sixPack } from '../helpers/shop';
import { cartPage, comboBuilder, cop, decidePayment, expect, expectCartCount, fillCheckout, goToPayment, horizontalOverflow, orderPage, press, productPage, seedCart, storedCart, test } from '../helpers/web';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const PAGES = [
  '/',
  '/bebidas',
  '/bebidas/detox',
  '/bebidas/latte-ice',
  '/combos',
  '/digital',
  '/digital/borrador-01',
  '/carrito',
  '/pedido',
  '/nosotros',
  '/negocios',
  '/ayuda',
  '/privacidad',
  '/terminos',
  '/esta-pagina-no-existe',
];

test.describe('móvil: nada se desborda a lo ancho', () => {
  for (const path of PAGES) {
    test(`${path} cabe en 390 px`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('h1')).toBeVisible();
      expect(await page.evaluate(() => window.innerWidth)).toBe(390);
      expect(await horizontalOverflow(page), 'píxeles que se salen al cargar').toBeLessThanOrEqual(0);

      // Recorre la página hasta el final (aparecen las secciones animadas y las fotos diferidas).
      await page.evaluate(async () => {
        const step = window.innerHeight;
        for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
          window.scrollTo({ top: y, behavior: 'instant' });
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        }
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
      });
      expect(await horizontalOverflow(page), 'píxeles que se salen tras recorrerla').toBeLessThanOrEqual(0);
      // Y no se puede arrastrar de lado.
      expect(await page.evaluate(() => (window.scrollTo({ left: 500, behavior: 'instant' }), window.scrollX))).toBe(0);
    });
  }

  test('el carrito con productos y el formulario de pago caben en 390 px', async ({ page }) => {
    await seedCart(page, {
      items: [{ variantId: lata('detox').id, qty: 12 }, { variantId: litro('pink-cloud').id, qty: 2 }, { variantId: seed().ebook.variantId, qty: 1 }],
      bundles: [{ bundleId: sixPack().id, picks: [{ variantId: lata('detox').id, qty: 2 }, { variantId: lata('pink-cloud').id, qty: 2 }, { variantId: lata('sunset').id, qty: 2 }] }],
    });
    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(4);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    // Un error largo tampoco ensancha la página.
    await fillCheckout(page, { ...customer('ancho'), phone: 'abc' }, { address: 'Carrera 14 con calle 21 norte, conjunto Altos de la Pradera, torre 3, apartamento 504' });
    await c.submit.click();
    await expect(c.error).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    // Cada línea y cada campo quedan dentro de la pantalla.
    for (const box of [...(await c.lines.all()), c.name, c.email, c.phone, c.city, c.address, c.submit]) {
      const rect = (await box.boundingBox())!;
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(390.5);
    }
  });

  test('la página de un pedido pagado cabe en 390 px', async ({ page, request }) => {
    const order = await paidOrder(request, {
      items: [{ variantId: lata('latte-ice').id, qty: 3 }, { variantId: seed().ebook.variantId, qty: 1 }],
      bundles: [{ bundleId: sixPack().id, picks: [{ variantId: lata('detox').id, qty: 1 }, { variantId: lata('pink-cloud').id, qty: 2 }, { variantId: lata('sunset').id, qty: 3 }] }],
    });
    await page.goto(`/pedido?id=${order.id}&t=${order.token}`);
    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.lines).toHaveCount(4);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });
});

test.describe('móvil: menú', () => {
  test('el menú se abre con el botón, muestra las secciones y se cierra', async ({ page }) => {
    await page.goto('/');
    const burger = page.locator('.nav-burger');
    const drawer = page.locator('#menu-movil');
    // En móvil no hay enlaces en la barra: solo logo, carrito y el botón del menú.
    await expect(page.getByRole('navigation', { name: 'Principal' })).toBeHidden();
    await expect(burger).toBeVisible();
    await expect(page.locator('[data-cart-link]')).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(burger).toHaveAttribute('aria-expanded', 'false');
    await expect(burger).toHaveAccessibleName('Abrir menú');

    await burger.click();
    await expect(drawer).toBeVisible();
    await expect(burger).toHaveAttribute('aria-expanded', 'true');
    await expect(burger).toHaveAccessibleName('Cerrar menú');
    for (const [label, href] of [['Bebidas', '/bebidas'], ['E-books', '/digital']]) {
      await expect(drawer.locator(`a.drawer-door[href="${href}"]`)).toBeVisible();
      await expect(drawer.locator(`a.drawer-door[href="${href}"]`)).toContainText(label);
    }
    for (const [label, href] of [['Combos', '/combos'], ['Nosotros', '/nosotros'], ['Negocios', '/negocios'], ['Ayuda', '/ayuda']]) {
      await expect(drawer.locator(`.drawer-links a[href="${href}"]`)).toHaveText(label);
      await expect(drawer.locator(`.drawer-links a[href="${href}"]`)).toBeVisible();
    }
    await expect(drawer.getByRole('link', { name: 'Escríbenos por WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\//);
    // Con el menú abierto la página de fondo no se desplaza, y nada se sale de lado.
    expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe('hidden');
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    // Se cierra con el mismo botón…
    await burger.click();
    await expect(drawer).toBeHidden();
    await expect(burger).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe('');
    // …y con Escape.
    await burger.click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  });

  test('desde el menú se llega a cada sección', async ({ page }) => {
    const targets: [string, string][] = [
      ['a.drawer-door[href="/bebidas"]', '/bebidas'],
      ['a.drawer-door[href="/digital"]', '/digital'],
      ['.drawer-links a[href="/combos"]', '/combos'],
      ['.drawer-links a[href="/nosotros"]', '/nosotros'],
      ['.drawer-links a[href="/negocios"]', '/negocios'],
      ['.drawer-links a[href="/ayuda"]', '/ayuda'],
    ];
    await page.goto('/');
    for (const [selector, path] of targets) {
      await page.locator('.nav-burger').click();
      await page.locator('#menu-movil').locator(selector).click();
      await expect(page).toHaveURL(`${SITE_ORIGIN}${path}`);
      await expect(page.locator('#menu-movil')).toBeHidden();
      await expect(page.locator('h1')).toBeVisible();
    }
    // La sección actual queda marcada dentro del menú.
    await page.locator('.nav-burger').click();
    await expect(page.locator('#menu-movil .drawer-links a[aria-current="page"]')).toHaveText('Ayuda');
  });
});

test.describe('móvil: comprar', () => {
  test('ficha: elegir presentación, agregar y usar la barra de compra fija', async ({ page }) => {
    const liter = litro('detox');
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await expect(p.buybar).not.toHaveAttribute('data-show');

    await p.format('1 litro').tap();
    await expect(p.radio('litro')).toBeChecked();
    await expect(p.price).toHaveText(cop(liter.price));
    await p.plus.tap();
    await expect(p.qty).toHaveText('2');
    await p.add.tap();
    await expect(p.added).toBeVisible();
    await expectCartCount(page, 2);

    // Al bajar, el botón principal sale de pantalla y aparece la barra fija con el total.
    await page.locator('.pdp-related').scrollIntoViewIfNeeded();
    await expect(p.buybar).toHaveAttribute('data-show');
    await expect(p.buybar).toBeInViewport();
    await expect(p.buybar.locator('[data-buybar-total]')).toHaveText(cop(2 * liter.price));
    await expect(p.buybarCta).toHaveText('Agregar');
    await p.buybarCta.tap();
    await expectCartCount(page, 4);
    expect((await storedCart(page)).items).toEqual([{ variantId: liter.id, qty: 4 }]);
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/detox`);
  });

  test('combos: armar la caja con el dedo y agregarla', async ({ page }) => {
    await page.goto('/combos');
    const b = comboBuilder(page);
    for (let i = 0; i < 3; i++) await b.plus('Detox').tap();
    for (let i = 0; i < 3; i++) await b.plus('Sunset').tap();
    await expect(b.left).toHaveText('Tu combo está completo.');
    await b.add.tap();
    await expect(b.added).toBeVisible();
    await expectCartCount(page, 1);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });

  test('carrito: el resumen va debajo de los productos y los controles responden al toque', async ({ page }) => {
    const detox = lata('detox');
    await seedCart(page, { items: [{ variantId: detox.id, qty: 1 }, { variantId: lata('sunset').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const lines = (await page.locator('.cart-lines').boundingBox())!;
    const summary = (await page.locator('.cart-summary').boundingBox())!;
    expect(summary.y).toBeGreaterThanOrEqual(lines.y + lines.height);
    expect(summary.width).toBeGreaterThan(300);

    await c.line('Detox').getByRole('button', { name: 'Agregar uno' }).tap();
    await expect(c.line('Detox').locator('.qty span')).toHaveText('2');
    await c.line('Sunset').getByRole('button', { name: 'Quitar', exact: true }).tap();
    await expect(c.lines).toHaveCount(1);
    await expect(c.total).toHaveText(cop(2 * detox.price + DELIVERY_FEE));
    // Campos cómodos para el dedo (al menos 44 px de alto) y sin zoom forzado al enfocar (texto ≥ 16 px).
    for (const field of [c.name, c.email, c.phone, c.city, c.address, c.notes, c.submit]) {
      expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await c.name.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await expect(c.email).toHaveAttribute('type', 'email');
    await expect(c.phone).toHaveAttribute('type', 'tel');
  });

  test('compra completa desde el teléfono: del menú al pedido pagado', async ({ page }) => {
    const who = customer('movil');
    const pink = lata('pink-cloud');
    const before = await db.stock(pink.id);

    await page.goto('/');
    await page.locator('.nav-burger').click();
    await page.locator('#menu-movil a.drawer-door[href="/bebidas"]').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas`);
    await page.locator('#todas .drink-card', { hasText: 'Pink Cloud' }).getByRole('link').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/pink-cloud`);

    const p = productPage(page);
    await press(p.plus, 2);
    await p.add.tap();
    await expectCartCount(page, 3);
    await page.locator('[data-cart-link]').tap();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);

    const c = cartPage(page);
    await expect(c.total).toHaveText(cop(3 * pink.price + DELIVERY_FEE));
    await fillCheckout(page, who, { city: 'La Tebaida', address: 'Calle 12 # 6-40' });
    await goToPayment(page);
    const { id } = await decidePayment(page, 'approved');

    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    await expect(o.text).toContainText('La Tebaida');
    await expect(o.total).toHaveText(cop(3 * pink.price + DELIVERY_FEE));
    await expect(o.total).toBeInViewport();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    expect(await db.order(id)).toMatchObject({ status: 'paid', email: who.email, city: 'La Tebaida', total: 3 * pink.price + DELIVERY_FEE });
    expect(await db.stock(pink.id)).toBe(before - 3);
    await expectCartCount(page, 0);
  });
});
