// E-books: compra sin dirección, pedido mixto con bebidas y descarga con el enlace del correo.
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { linksIn, waitForEmail } from '../helpers/log';
import { customer, lata, seed } from '../helpers/shop';
import { cartPage, cop, decidePayment, expect, expectCartCount, fillCheckout, goToPayment, orderPage, productPage, storedCart, test } from '../helpers/web';

// Abre el enlace en el navegador y devuelve el archivo que se descargó.
async function download(page: Page, link: string) {
  const started = page.waitForEvent('download');
  // Un enlace que descarga no "carga" una página: goto se interrumpe y eso es lo esperado.
  await page.goto(link).catch(() => {});
  const file = await started;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test.describe('ficha del e-book', () => {
  test('la biblioteca lista solo los e-books publicados y lleva a la ficha', async ({ page }) => {
    const ebook = seed().ebook;
    await page.goto('/digital');
    const cards = page.locator('.ebook-card');
    // Los otros dos e-books del catálogo sembrado son borradores: no se publican.
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(ebook.name);
    await expect(cards.first()).toContainText(cop(ebook.price));

    await cards.first().getByRole('link').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/digital/${ebook.slug}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(ebook.name);
    await expect(page.locator('.eb-price')).toHaveText(cop(ebook.price));
    await expect(page.locator('.eb-buy')).toContainText('Te llega al correo apenas se confirma el pago');

    for (const draft of ['borrador-02', 'borrador-03']) expect((await page.request.get(`${SITE_ORIGIN}/digital/${draft}`)).status(), draft).toBe(404);
  });

  test('"Comprar e-book" lo pone una sola vez en el carrito y lleva a pagar', async ({ page }) => {
    const ebook = seed().ebook;
    await page.goto(`/digital/${ebook.slug}`);
    await page.getByRole('link', { name: 'Comprar e-book' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line(ebook.name)).toContainText('PDF');
    await expect(c.total).toHaveText(cop(ebook.price));
    await expectCartCount(page, 1);

    // Volver y comprarlo otra vez no lo duplica.
    await page.goto(`/digital/${ebook.slug}`);
    await page.getByRole('link', { name: 'Comprar e-book' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    await expect(c.lines).toHaveCount(1);
    expect(await storedCart(page)).toEqual({ items: [{ variantId: ebook.variantId, qty: 1 }], bundles: [] });
    await expect(c.total).toHaveText(cop(ebook.price));
  });
});

test.describe('compra de e-books', () => {
  test('solo e-book: sin dirección ni domicilio, y el enlace del correo descarga el PDF', async ({ page }) => {
    const ebook = seed().ebook;
    const who = customer('lectora');
    await page.goto(`/digital/${ebook.slug}`);
    await page.getByRole('link', { name: 'Comprar e-book' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);

    const c = cartPage(page);
    await expect(c.delivery).toBeHidden();
    await expect(c.feeRow).toBeHidden();
    await expect(c.digitalNote).toBeVisible();
    // Solo nombre, correo, celular y la autorización.
    await fillCheckout(page, who, { city: null });
    await goToPayment(page);
    await expect(page.locator('[data-total]')).toHaveText(String(ebook.price));
    const { id } = await decidePayment(page, 'approved');

    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    const masked = who.email.replace(/^(.{2}).*(@.*)$/, '$1•••$2');
    await expect(o.text).toHaveText(`Te enviamos los e-books a ${masked}.`);
    await expect(o.root).not.toContainText(who.email);
    await expect(o.root).not.toContainText('WhatsApp para coordinar la entrega');
    await expect(o.lines).toHaveCount(1);
    await expect(o.lines.first()).toContainText(`1 × ${ebook.name}`);
    await expect(o.root).not.toContainText('Domicilio');
    await expect(o.total).toHaveText(cop(ebook.price));
    await expectCartCount(page, 0);

    const row = await db.order(id);
    expect(row).toMatchObject({ status: 'paid', total: ebook.price, delivery_fee: 0, has_physical: false, has_digital: true, fulfillment: 'not_required', stock_state: 'none', city: null, address: null });
    await expect(o.number).toHaveText(`Pedido BLD-${row.number}`);
    expect((await db.emails(id)).map((e) => [e.kind, e.status]).sort()).toEqual([['customer_paid', 'sent'], ['team_paid', 'sent']]);

    // El correo trae el enlace de descarga, y el enlace entrega el PDF.
    const mail = await waitForEmail({ to: who.email, subject: `BLD-${row.number}` });
    expect(mail.subject).toBe(`Blend: tus e-books del pedido BLD-${row.number}`);
    const link = linksIn(mail.text).find((l) => l.startsWith(`${API_ORIGIN}/d/`));
    expect(link, 'enlace de descarga en el correo').toBeTruthy();

    const file = await download(page, link!);
    expect(file.name).toBe('guia-de-prueba.pdf');
    expect(file.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.bytes.toString('latin1')).toContain('E-book de prueba Blend');
    const [grant] = await db.grants(id);
    expect(grant).toMatchObject({ downloads: 1, max_downloads: 5, revoked_at: null });
  });

  test('un enlace de descarga inventado muestra un aviso y no entrega nada', async ({ page }) => {
    const res = await page.goto(`${API_ORIGIN}/d/${'x'.repeat(43)}`);
    expect(res!.status()).toBe(410);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Este enlace ya no funciona');
    await expect(page.locator('body')).toContainText('Escríbenos y te enviamos otro.');
  });

  test('pedido mixto: e-book y bebida, con domicilio, entrega y descarga', async ({ page }) => {
    const ebook = seed().ebook;
    const latte = lata('latte-ice');
    const who = customer('mixto');
    const before = await db.stock(latte.id);
    const total = ebook.price + 2 * latte.price + DELIVERY_FEE;

    // El e-book desde su ficha y la bebida desde la suya.
    await page.goto(`/digital/${ebook.slug}`);
    await page.getByRole('link', { name: 'Comprar e-book' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/carrito`);
    await page.goto('/bebidas/latte-ice');
    await productPage(page).plus.click();
    await productPage(page).add.click();
    await expectCartCount(page, 3);

    await page.goto('/carrito');
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(2);
    // Con una bebida en el pedido sí se pide la dirección y se cobra el domicilio.
    await expect(c.delivery).toBeVisible();
    await expect(c.digitalNote).toBeVisible();
    await expect(c.subtotal).toHaveText(cop(ebook.price + 2 * latte.price));
    await expect(c.fee).toHaveText(cop(DELIVERY_FEE));
    await expect(c.total).toHaveText(cop(total));

    await fillCheckout(page, who, { city: 'Circasia', address: 'Vereda La Cristalina, finca El Recreo' });
    await goToPayment(page);
    const { id } = await decidePayment(page, 'approved');

    const o = orderPage(page);
    await expect(o.title).toHaveText('Gracias, tu pago está confirmado');
    const masked = who.email.replace(/^(.{2}).*(@.*)$/, '$1•••$2');
    await expect(o.text).toHaveText(`Te enviamos los e-books a ${masked}. Te escribimos por WhatsApp para coordinar la entrega en Circasia.`);
    await expect(o.lines).toHaveCount(3);
    await expect(o.list).toContainText(`1 × ${ebook.name}`);
    await expect(o.list).toContainText('2 × Latte Ice');
    await expect(o.list).toContainText('Domicilio · Circasia');
    await expect(o.total).toHaveText(cop(total));

    const row = await db.order(id);
    expect(row).toMatchObject({ status: 'paid', total, delivery_fee: DELIVERY_FEE, has_physical: true, has_digital: true, fulfillment: 'pending', stock_state: 'sold', city: 'Circasia' });
    expect(row.stock_lines).toEqual([{ variantId: latte.id, qty: 2 }]);
    expect(await db.stock(latte.id)).toBe(before - 2);

    // Un solo correo al cliente con todo: la bebida, la dirección y el enlace del e-book.
    const mail = await waitForEmail({ to: who.email, subject: `BLD-${row.number}` });
    expect(mail.subject).toBe(`Blend: tu pedido BLD-${row.number} está confirmado`);
    expect(mail.text).toContain('Latte Ice');
    expect(mail.text).toContain('Vereda La Cristalina');
    const link = linksIn(mail.text).find((l) => l.startsWith(`${API_ORIGIN}/d/`));
    expect(link, 'enlace de descarga en el correo').toBeTruthy();
    const file = await download(page, link!);
    expect(file.name).toBe('guia-de-prueba.pdf');
    expect(file.bytes.subarray(0, 5).toString()).toBe('%PDF-');

    await page.goto('/carrito');
    await expect(cartPage(page).empty).toBeVisible();
  });

  test('e-book con pago rechazado: no se envía ningún enlace', async ({ page }) => {
    const ebook = seed().ebook;
    const who = customer('sinpago');
    await page.goto(`/digital/${ebook.slug}`);
    await page.getByRole('link', { name: 'Comprar e-book' }).click();
    await fillCheckout(page, who, { city: null });
    await goToPayment(page);
    const { id } = await decidePayment(page, 'rejected');
    await expect(orderPage(page).title).toHaveText('El pago no se completó');
    expect(await db.order(id)).toMatchObject({ status: 'failed', has_digital: true });
    expect(await db.grants(id)).toHaveLength(0);
    expect(await db.emails(id)).toHaveLength(0);
    // El e-book sigue en el carrito para reintentar.
    await expectCartCount(page, 1);
  });
});
