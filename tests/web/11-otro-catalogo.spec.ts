// La tienda compilada con un catálogo como el que hoy tiene el panel real, distinto al sembrado:
// sin e-books publicados, con combos de un solo sabor y sin descripción, otra tarifa de domicilio y
// menos municipios. Comprueba que lo que se lee depende de esos datos y no de textos fijos
// (auditoría del 15 dic 2026: T3, T4, T5 y T7).
import { CART_KEY, cartPage, cop, expect, expectCartCount, ldNode, ldNodesOf, parseCop, test, type WebCart } from '../helpers/web';
import { buildVariant, visibleText, type Catalog, type VariantSite } from './variante';

const FEE = 8500;
const CITIES = ['Armenia', 'Calarcá', 'Circasia', 'Córdoba', 'Filandia', 'La Tebaida', 'Montenegro', 'Quimbaya', 'Salento'];
const AREA = 'Armenia y otros municipios del Quindío';
const feeText = new RegExp(`Domicilio ${cop(FEE).source} por pedido`);

let site: VariantSite;
const can = (slug: string) => site.catalog.products.find((p) => p.slug === slug)!.variants[0];
const combo = (slug: string) => site.catalog.bundles.find((b) => b.slug === slug)!;
const text = async (path: string) => visibleText((await site.html(path)).text);
// Solo el contenido de la página, sin el menú ni el pie.
const mainOf = (html: string) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));
// Texto del contenido de una sección (<section … id="…">) de un HTML.
const sectionText = (html: string, id: string) => visibleText(html.slice(html.indexOf(`id="${id}"`)).split('</section>')[0]);

function change(catalog: Catalog) {
  // Ningún e-book publicado.
  catalog.products = catalog.products.filter((p) => p.type !== 'ebook');
  // Otra tarifa y solo algunos municipios.
  catalog.delivery = { fee: FEE, cities: CITIES, note: '' };
  // Los combos llegan sin descripción, y hay dos de un solo sabor: uno con descuento y otro sin él.
  const loose = (slug: string) => catalog.products.find((p) => p.slug === slug)!.variants[0];
  const base = { description: '', size: 6, pricing: 'fixed' as const, prices: {}, featured: false, image: null };
  for (const b of catalog.bundles) b.description = '';
  catalog.bundles.push(
    { ...base, id: 'combo-latte', slug: 'six-pack-latte-ice', name: 'Six pack Latte Ice', price: 6 * loose('latte-ice').price - 12000, order: 2, variantIds: [loose('latte-ice').id] },
    { ...base, id: 'combo-americano', slug: 'six-pack-americano-ice', name: 'Six pack Americano Ice', price: 6 * loose('americano-ice').price, order: 3, variantIds: [loose('americano-ice').id] },
  );
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  site = await buildVariant('otro-catalogo', change);
});
test.afterAll(async () => {
  await site?.close();
});

test.describe('sin e-books publicados', () => {
  // Auditoría T4: la tienda invitaba a "Ver los e-books" y explicaba cómo comprarlos sin tener ninguno.
  test('el inicio no los ofrece para comprar: los anuncia y deja avisar por WhatsApp', async ({ page }) => {
    await page.goto(`${site.origin}/`);
    await expect(page).toHaveTitle('Blend · Bebidas frías sin azúcar añadida en Armenia');
    expect(await page.locator('head meta[name="description"]').getAttribute('content')).not.toMatch(/e-?book/i);

    const main = page.locator('main');
    await expect(main.getByRole('link', { name: 'Ver los e-books' })).toHaveCount(0);
    await expect(main.locator('a[href^="/digital/"]')).toHaveCount(0);
    // Sin el paso a paso de una compra que todavía no existe.
    await expect(main.locator('#como-lo-recibes')).toHaveCount(0);
    await expect(main).not.toContainText('Cómo lo recibes');

    await expect(main).toContainText('E-books · muy pronto');
    const notify = main.getByRole('link', { name: 'Avísame por WhatsApp' });
    await expect(notify).toHaveAttribute('href', /^https:\/\/wa\.me\/573113667282\?text=/);
    expect(new URL((await notify.getAttribute('href'))!).searchParams.get('text')).toBe('Hola Blend, avísame cuando salgan los e-books.');

    // El menú y el pie lo dicen igual.
    await expect(page.getByRole('navigation', { name: 'Principal' }).locator('a[href="/digital"]')).toHaveText('E-books · muy pronto');
    await expect(page.locator('footer').locator('a[href="/digital"]')).toHaveText('E-books · muy pronto');
    await expect(page.locator('footer')).not.toContainText('Cómo los recibes');
  });

  test('la página de e-books avisa que vienen pronto, sin lista ni instrucciones de compra', async ({ page }) => {
    const res = await page.goto(`${site.origin}/digital`);
    expect(res!.status()).toBe(200);
    const main = page.locator('main');
    await expect(main.locator('h1')).toHaveCount(1);
    await expect(main).toContainText('Blend Digital · muy pronto');
    await expect(main).toContainText('Estamos preparando los primeros e-books de Blend');
    await expect(main.getByRole('link', { name: 'Avísame por WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/573113667282\?text=/);
    await expect(main.locator('a[href^="/digital/"]')).toHaveCount(0);
    await expect(main.locator('#como-lo-recibes')).toHaveCount(0);
    await expect(main).not.toContainText(/Comprar|Mercado Pago/);
  });

  test('ayuda, términos, 404 y carrito vacío tampoco hablan de comprarlos', async () => {
    const ayuda = (await site.html('/ayuda')).text;
    expect(ayuda).toContain('<title>Ayuda: domicilio, pagos y pedidos · Blend</title>');
    const ebooks = sectionText(ayuda, 'e-books');
    expect(ebooks).toContain('E-books · muy pronto');
    expect(ebooks).toContain('¿Ya puedo comprar e-books?');
    expect(visibleText(ayuda)).not.toMatch(/¿Cómo los recibo\?|¿En qué formato llegan\?|Los e-books no pagan domicilio/);

    expect(visibleText(mainOf((await site.html('/terminos')).text))).not.toMatch(/e-?books?/i);

    const missing = await site.html('/no-existe');
    expect(missing.status).toBe(404);
    expect(missing.text).not.toContain('Ver los e-books');
    expect(missing.text).toMatch(/<a [^>]*href="\/combos"[^>]*>\s*Ver los combos\s*<\/a>/);

    const cart = (await site.html('/carrito')).text;
    expect(cart).not.toContain('Ver e-books');
    expect(cart).toMatch(/<a [^>]*href="\/combos"[^>]*>\s*Ver combos\s*<\/a>/);

    // Los borradores no se publican.
    expect((await site.html('/digital/borrador-01')).status).toBe(404);
  });

  test('el sitemap no incluye la página de e-books mientras esté vacía', async () => {
    const xml = (await site.html('/sitemap-0.xml')).text;
    const paths = [...xml.matchAll(/<loc>https:\/\/www\.univerxoblend\.com([^<]*)<\/loc>/g)].map((m) => m[1] || '/');
    expect(paths).toEqual(expect.arrayContaining(['/', '/bebidas', '/bebidas/detox', '/combos', '/nosotros', '/negocios', '/ayuda']));
    expect(paths.filter((p) => p.startsWith('/digital'))).toEqual([]);
  });
});

test.describe('otra tarifa y otros municipios', () => {
  // Auditoría T5: la tarifa y la zona estaban escritas a mano en varias páginas, cada una con su versión.
  test('cada página dice la tarifa y la cobertura que hay en el panel', async () => {
    for (const path of ['/', '/bebidas', '/bebidas/detox', '/bebidas/americano-ice', '/combos', '/carrito', '/terminos']) {
      const body = await text(path);
      expect(body, path).toMatch(feeText);
      expect(body, path).toContain(AREA);
      expect(body, path).not.toContain('todo el Quindío');
      for (const m of body.matchAll(/[Dd]omicilio(?: de)? (\$\s?[\d.]+\d)/g)) expect(parseCop(m[1]), `${path}: "${m[0]}"`).toBe(FEE);
    }
  });

  test('ayuda lista esos municipios, y los datos para buscadores también', async () => {
    const ayuda = (await site.html('/ayuda')).text;
    const entregas = sectionText(ayuda, 'entregas');
    expect(entregas).toMatch(feeText);
    expect(entregas).toContain(`Los municipios con domicilio son ${CITIES.slice(0, -1).join(', ')} y ${CITIES.at(-1)}.`);
    const chips = [...ayuda.split('aria-label="Municipios con domicilio"')[1].split('</ul>')[0].matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1]);
    expect(chips).toEqual(CITIES);
    for (const gone of ['Buenavista', 'Génova', 'Pijao']) expect(visibleText(ayuda)).not.toContain(gone);
    expect(ayuda.match(/<meta name="description" content="([^"]*)"/)![1]).toMatch(new RegExp(`domicilio de ${cop(FEE).source}`));

    const home = ldNodesOf((await site.html('/')).text);
    expect(ldNode(home, 'Organization')!.areaServed.map((a: { name: string }) => a.name)).toEqual(CITIES.map((city) => `${city}, Quindío`));
    const product = ldNode(ldNodesOf((await site.html('/bebidas/detox')).text), 'Product')!;
    expect(product.offers.shippingDetails.shippingRate).toMatchObject({ value: FEE, currency: 'COP' });
  });
});

test.describe('combos sin descripción y de un solo sabor', () => {
  // Auditoría T3: sin descripción en el panel, todos los combos heredaban la del six pack Flow.
  test('cada combo se describe con sus propios sabores y su ahorro real', async () => {
    const html = (await site.html('/combos')).text;

    const flow = sectionText(html, 'six-pack-flow');
    expect(flow).toContain('Seis latas combinadas a tu gusto: todas del mismo sabor o una mezcla de Detox, Pink Cloud y Sunset.');
    expect(flow).toMatch(new RegExp(`Ahorras ${cop(6 * can('detox').price - combo('six-pack-flow').price).source} frente a comprarlas sueltas\\.`));

    const latte = sectionText(html, 'six-pack-latte-ice');
    expect(latte).toContain('Six pack Latte Ice. Seis latas de Latte Ice.');
    expect(latte).toMatch(cop(combo('six-pack-latte-ice').price));
    expect(latte).toMatch(new RegExp(`Ahorras ${cop(12000).source} frente a comprarlas sueltas\\.`));
    expect(latte).not.toMatch(/Flow|Detox|Pink Cloud|Sunset|Americano/);

    // Sin descuento frente a las latas sueltas, no promete ahorro.
    const americano = sectionText(html, 'six-pack-americano-ice');
    expect(americano).toContain('Six pack Americano Ice. Seis latas de Americano Ice.');
    expect(americano).not.toMatch(/Ahorras|Flow|Detox|Pink Cloud|Sunset|Latte/);

    for (const section of [flow, latte, americano]) {
      expect(section).toContain(`Entregamos frías en ${AREA}.`);
      expect(section).toMatch(feeText);
    }
  });

  // Auditoría T7: en un combo de un solo sabor había que sumar las seis latas una por una para poder agregarlo.
  test('el combo de un solo sabor viene completo: se agrega de una vez y llega bien al carrito', async ({ page }) => {
    const latte = combo('six-pack-latte-ice');
    await page.goto(`${site.origin}/combos`);
    const section = page.locator('section.pack#six-pack-latte-ice');
    await expect(section.locator('li.pack-pick')).toHaveCount(1);
    await expect(section.locator('button[data-step]')).toHaveCount(0);
    await expect(section.locator('.pack-fixed')).toHaveText('6 latas');
    await expect(section.locator('[data-left]')).toHaveText('Tu combo ya viene completo.');
    await expect(section.locator('[data-pack-total]')).toHaveText(cop(latte.price));

    const add = section.locator('[data-pack-add]');
    await expect(add).toHaveText('Agregar combo al carrito');
    await expect(add).toBeEnabled();
    await add.click();
    await expect(section.locator('[data-pack-added]')).toContainText('Tu combo quedó en el carrito.');
    await expectCartCount(page, 1);
    // Sigue listo para agregar otro igual.
    await expect(add).toBeEnabled();
    await expect(section.locator('[data-left]')).toHaveText('Tu combo ya viene completo.');

    const stored = (await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), CART_KEY)) as WebCart;
    expect(stored.items).toEqual([]);
    expect(stored.bundles.map((b) => ({ bundleId: b.bundleId, picks: b.picks }))).toEqual([{ bundleId: latte.id, picks: [{ variantId: can('latte-ice').id, qty: 6 }] }]);

    // En el carrito: el combo con su detalle, el domicilio del panel y solo los municipios con entrega.
    await section.locator('[data-pack-added]').getByRole('link', { name: 'Ver carrito' }).click();
    await expect(page).toHaveURL(`${site.origin}/carrito`);
    const c = cartPage(page);
    await expect(c.lines).toHaveCount(1);
    await expect(c.line('Six pack Latte Ice')).toContainText('6 × Latte Ice');
    await expect(c.subtotal).toHaveText(cop(latte.price));
    await expect(c.fee).toHaveText(cop(FEE));
    await expect(c.total).toHaveText(cop(latte.price + FEE));
    expect(await c.city.locator('option:not([value=""])').allTextContents()).toEqual(CITIES);
    await expect(c.delivery).toContainText(`Entregamos en ${AREA}.`);
  });

  test('el six pack de varios sabores sigue armándose lata por lata', async ({ page }) => {
    await page.goto(`${site.origin}/combos`);
    const section = page.locator('section.pack#six-pack-flow');
    await expect(section.locator('li.pack-pick')).toHaveCount(3);
    await expect(section.locator('[data-pack-add]')).toBeDisabled();
    await expect(section.locator('[data-left]')).toHaveText('Elige 6 latas.');
    for (let i = 0; i < 5; i++) await section.getByRole('button', { name: 'Agregar una Detox', exact: true }).click();
    await expect(section.locator('[data-left]')).toHaveText('Te falta 1 lata.');
    await section.getByRole('button', { name: 'Agregar una Sunset', exact: true }).click();
    await expect(section.locator('[data-left]')).toHaveText('Tu combo está completo.');
    await expect(section.locator('[data-pack-add]')).toBeEnabled();
  });
});
