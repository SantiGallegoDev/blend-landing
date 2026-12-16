// Correcciones de la auditoría del 15 dic 2026 en la tienda: lo que cada página dice coincide con los
// datos del panel (tarifa, municipios, presentaciones), los textos legales no muestran notas internas
// y los datos para buscadores y redes corresponden a lo que se ve.
import type { APIRequestContext } from '@playwright/test';
import { DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { customer, lata, litro, seed, sixPack } from '../helpers/shop';
import { brokenImages, cartPage, cop, expect, fillCheckout, goToPayment, ldNode, ldNodes, ldNodesOf, parseCop, productPage, seedCart, test } from '../helpers/web';
import { visibleText } from './variante';

const DOMAIN = 'https://www.univerxoblend.com';
const DRINKS = ['detox', 'pink-cloud', 'sunset', 'latte-ice', 'americano-ice'];
// Páginas de la tienda (sin /brand, que es interna).
const PAGES = ['/', '/bebidas', ...DRINKS.map((d) => `/bebidas/${d}`), '/combos', '/digital', '/digital/borrador-01', '/carrito', '/pedido', '/nosotros', '/negocios', '/ayuda', '/privacidad', '/terminos'];
// El entorno de pruebas tiene con domicilio los 12 municipios del departamento.
const AREA = 'todo el Quindío';
const EVENTS = 'Los eventos y las bebidas personalizadas se encargan con mínimo 24 horas.';

const feeText = new RegExp(`Domicilio ${cop(DELIVERY_FEE).source} por pedido`);
const pageHtml = async (request: APIRequestContext, path: string) => (await request.get(`${SITE_ORIGIN}${path}`)).text();
const meta = (html: string, key: string) => html.match(new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`))?.[1];
// Dirección de este mismo recurso en la copia local (las páginas publican las del dominio real).
const local = (url: string) => url.replace(DOMAIN, SITE_ORIGIN);

// Ancho y alto de un JPEG (los lee de su cabecera).
function jpegSize(file: Buffer): [width: number, height: number] {
  for (let i = 2; i < file.length - 9; ) {
    if (file[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = file[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [file.readUInt16BE(i + 7), file.readUInt16BE(i + 5)];
    i += 2 + file.readUInt16BE(i + 2);
  }
  throw new Error('No es un JPEG con tamaño');
}

test.describe('nosotros', () => {
  // Auditoría T1: mientras no exista la foto de los fundadores se veía un marco vacío con la ruta del archivo.
  test('sin la foto de los fundadores no queda un marco vacío ni la ruta del archivo', async ({ page }) => {
    await page.goto('/nosotros');
    const main = page.locator('main');
    const portrait = main.locator('figure.portrait');
    if (await portrait.count()) {
      // Cuando la foto exista, el bloque vuelve solo y la imagen carga.
      await expect(portrait.locator('img')).toBeVisible();
      expect(await brokenImages(page)).toEqual([]);
    } else {
      await expect(main.locator('.story-grid')).toHaveClass(/is-solo/);
    }
    await expect(main.locator('[aria-label^="Espacio reservado"]')).toHaveCount(0);
    await expect(main).not.toContainText('Aquí va su foto');
    await expect(main).not.toContainText('src/assets');
    await expect(main).toContainText('Katherine y Simón');
  });
});

test.describe('textos legales', () => {
  // Auditoría T2: las dos páginas mostraban el esqueleto de un documento ("Documento en preparación",
  // "Identificación de Blend, NIT…") a la vista del comprador.
  for (const [path, title] of [['/privacidad', 'Política de privacidad'], ['/terminos', 'Términos y condiciones']]) {
    test(`${path}: un resumen de lo que pasa hoy, sin notas internas`, async ({ page }) => {
      await page.goto(path);
      const main = page.locator('main');
      await expect(main.locator('h1')).toHaveText(title);
      for (const internal of ['Documento en preparación', 'Identificación de Blend', 'Canal, plazos', 'Fecha de entrada en vigor', /\bNIT\b/, /pendiente/i]) {
        await expect(main).not.toContainText(internal);
      }
      // Dice dónde se paga y cómo escribirle a Blend.
      await expect(main).toContainText(/El pago se hace (en línea, )?en Mercado Pago/);
      await expect(main.getByRole('link', { name: 'ventas@univerxoblend.com' })).toHaveAttribute('href', 'mailto:ventas@univerxoblend.com');
      await expect(main.getByRole('link', { name: '311 366 7282' })).toHaveAttribute('href', /^https:\/\/wa\.me\/573113667282/);
      // Mientras no esté el documento completo, los buscadores no la indexan.
      await expect(page.locator('head meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    });
  }

  test('los términos repiten la tarifa y la cobertura del panel, no otras', async ({ page }) => {
    await page.goto('/terminos');
    const main = page.locator('main');
    await expect(main).toContainText(`Entregamos en ${AREA}`);
    await expect(main).toContainText(feeText);
  });
});

test.describe('domicilio: una sola versión en toda la tienda', () => {
  // Auditoría T5: cada página decía algo distinto ("Armenia y alrededores", "Eje Cafetero", otra tarifa…).
  test('la tarifa y la cobertura salen del panel y se leen igual en cada página', async ({ page }) => {
    for (const path of ['/', '/bebidas', '/bebidas/detox', '/bebidas/latte-ice', '/combos']) {
      await page.goto(path);
      await expect(page.locator('main'), path).toContainText(`en ${AREA}`);
      await expect(page.locator('main'), path).toContainText(feeText);
    }
  });

  test('ninguna página menciona otra tarifa, otra zona ni tiempos de entrega que nadie prometió', async ({ request }) => {
    for (const path of PAGES) {
      const text = visibleText(await pageHtml(request, path));
      expect(text, path).not.toMatch(/alrededores|Eje Cafetero/);
      // "Mínimo 24 horas" es solo para eventos y bebidas personalizadas.
      expect(text.split(EVENTS).join(' '), path).not.toMatch(/24 horas/);
      for (const m of text.matchAll(/[Dd]omicilio(?: de)? (\$\s?[\d.]+\d)/g)) expect(parseCop(m[1]), `${path}: "${m[0]}"`).toBe(DELIVERY_FEE);
      // El nombre genérico es "combo" ("Six pack …" es el nombre propio de cada uno).
      expect(text, path).not.toMatch(/\bcajas?\b/i);
    }
  });

  test('ayuda lista los municipios con domicilio y responde cuánto cuesta y cuándo llega', async ({ page }) => {
    await page.goto('/ayuda#entregas');
    const group = page.locator('#entregas');
    await expect(group.getByRole('list', { name: 'Municipios con domicilio' }).getByRole('listitem')).toHaveText(seed().delivery.cities);
    await expect(group.locator('.help-cities')).toContainText(feeText);

    const answer = (question: string) => group.locator('details').filter({ has: page.locator('summary', { hasText: question }) }).locator('p');
    await group.locator('summary', { hasText: '¿Cuánto cuesta el domicilio?' }).click();
    await expect(answer('¿Cuánto cuesta el domicilio?')).toHaveText(new RegExp(`^${cop(DELIVERY_FEE).source} por pedido, sin importar cuántas bebidas lleves\\.`));
    await group.locator('summary', { hasText: '¿Cuándo llega mi pedido?' }).click();
    await expect(answer('¿Cuándo llega mi pedido?')).toHaveText('Si hay disponibilidad, entregamos de inmediato: después de pagar te escribimos por WhatsApp para acordar la hora.');
    await group.locator('summary', { hasText: '¿Dónde entregan?' }).click();
    await expect(answer('¿Dónde entregan?')).toContainText(`Entregamos en ${AREA}.`);
  });
});

test.describe('ficha: presentaciones', () => {
  // Auditoría T6: al elegir six pack o 1 litro, la ficha seguía hablando de "la lata".
  test('el texto acompaña a la presentación elegida: lata, six pack o 1 litro', async ({ page }) => {
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    const packNote = page.locator('[data-pack-note]');
    const formatNote = page.locator('[data-format-note]');
    const serve = page.locator('[data-serve]');
    const holds = page.locator('[data-holds]');

    // Lata (la que viene elegida).
    await expect(p.radio('lata')).toBeChecked();
    await expect(packNote).toBeHidden();
    await expect(formatNote).toBeHidden();
    await expect(holds).toHaveText('Cada lata trae 330 ml.');
    const canServe = (await serve.textContent())!.trim();
    expect(canServe).toContain('lata');

    // Six pack: cuánto se ahorra de verdad y dónde combinar sabores.
    await p.format('Six pack').click();
    await expect(packNote).toBeVisible();
    await expect(packNote).toContainText(new RegExp(`Ahorras ${cop(6 * lata('detox').price - sixPack().price).source} frente a 6 latas sueltas\\.`));
    await expect(packNote.getByRole('link', { name: 'Combinar sabores' })).toHaveAttribute('href', '/combos#six-pack-flow');
    await expect(formatNote).toBeHidden();
    await expect(holds).toHaveText('Cada lata trae 330 ml.');

    // 1 litro: ya no es una lata, y se avisa que la foto es de la lata.
    await p.format('1 litro').click();
    await expect(packNote).toBeHidden();
    await expect(formatNote).toBeVisible();
    await expect(formatNote).toHaveText('La foto muestra la lata de 330 ml.');
    await expect(serve).toHaveText('Sírvela fría, sola o sobre hielo.');
    await expect(holds).toHaveText('Esta presentación trae 1 litro.');

    // De vuelta a la lata todo queda como al principio.
    await p.format('Lata').click();
    await expect(formatNote).toBeHidden();
    await expect(serve).toHaveText(canServe);
    await expect(holds).toHaveText('Cada lata trae 330 ml.');
  });

  test('pocas unidades de 1 litro: el aviso nombra esa presentación', async ({ page }) => {
    await db.setStock(litro('detox').id, 2);
    await page.goto('/bebidas/detox');
    const p = productPage(page);
    await p.format('1 litro').click();
    await expect(p.low).toHaveText('Quedan 2 unidades de 1 litro.');
    await p.format('Lata').click();
    await expect(p.low).toBeHidden();
  });

  test('bebida sin six pack ni litro: no promete ahorros ni habla de otra presentación', async ({ page }) => {
    await page.goto('/bebidas/americano-ice');
    await expect(page.locator('[data-pack-note]')).toHaveCount(0);
    await expect(page.locator('[data-format-note]')).toBeHidden();
    await expect(page.locator('[data-holds]')).toHaveText('Cada lata trae 330 ml.');
  });
});

test.describe('carrito', () => {
  // Auditoría T11.
  test('explica para qué es el celular (solo si hay entrega) y dónde se paga', async ({ page }) => {
    await seedCart(page, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    const hint = c.form.locator('#phone-hint');
    await expect(hint).toHaveText('Te escribimos a este número para coordinar la entrega.');
    await expect(c.phone).toHaveAttribute('aria-describedby', 'phone-hint');
    await expect(c.form).toContainText('Pagas en Mercado Pago con tarjeta, PSE o Efecty. No guardamos los datos de tu tarjeta.');

    // Solo e-book: no hay entrega que coordinar.
    await seedCart(page, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] });
    await page.reload();
    await expect(c.submit).toBeVisible();
    await expect(hint).toBeHidden();
    await expect(c.phone).not.toHaveAttribute('aria-describedby', /./);
  });

  // Auditoría T12: al volver atrás desde Mercado Pago el botón podía quedar bloqueado en "Abriendo el pago seguro…".
  test('al volver atrás desde el pago, el botón queda listo para pagar otra vez', async ({ page }) => {
    await seedCart(page, { items: [{ variantId: lata('sunset').id, qty: 1 }] });
    await page.goto('/carrito');
    const c = cartPage(page);
    await fillCheckout(page, customer('volver'));
    await goToPayment(page);
    await page.goBack();
    await expect(c.submit).toBeEnabled();
    await expect(c.submit).toHaveText('Ir a pagar');

    // Si el navegador restaura la página tal como quedó (sin recargarla), avisa con "pageshow" y persisted.
    // El navegador de pruebas no guarda páginas así, por eso el aviso se dispara a mano.
    await c.submit.evaluate((button: HTMLButtonElement) => {
      button.disabled = true;
      button.textContent = 'Abriendo el pago seguro…';
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(c.submit).toBeEnabled();
    await expect(c.submit).toHaveText('Ir a pagar');
  });
});

test.describe('negocios', () => {
  // Auditoría C8: el formulario solo abría la aplicación de correo, que mucha gente no tiene configurada.
  test('el formulario arma el mensaje y lo abre en WhatsApp', async ({ page }) => {
    await page.goto('/negocios');
    const form = page.locator('form[data-dist-form]');
    const send = form.getByRole('button', { name: 'Enviar por WhatsApp' });
    // Se anota lo que la página intenta abrir (WhatsApp no es alcanzable desde las pruebas).
    await page.evaluate(() => {
      const w = window as unknown as { opened: string[] };
      w.opened = [];
      window.open = ((url?: string | URL) => {
        w.opened.push(String(url));
        return null;
      }) as typeof window.open;
    });
    const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);

    // Sin los datos obligatorios no se abre nada.
    await send.click();
    expect(await opened()).toEqual([]);

    await form.getByLabel('Tu nombre').fill('Ana Prueba');
    await form.getByLabel('Lugar o negocio').fill('Café de Prueba');
    await form.getByLabel('Ciudad').fill('Armenia');
    await form.getByLabel('Celular o correo').fill('300 123 4567');
    await expect(form.getByLabel('Cuéntanos en una línea (opcional)')).not.toHaveAttribute('required');
    await send.click();

    const urls = await opened();
    expect(urls).toHaveLength(1);
    const wa = new URL(urls[0]);
    expect(`${wa.origin}${wa.pathname}`).toBe('https://wa.me/573113667282');
    expect(wa.searchParams.get('text')!.split(/\r?\n/)).toEqual([
      'Hola Blend, quiero vender sus bebidas en mi negocio.',
      '',
      'Nombre: Ana Prueba',
      'Lugar o negocio: Café de Prueba',
      'Ciudad: Armenia',
      'Contacto: 300 123 4567',
    ]);

    // El correo sigue disponible como segunda opción, y la promesa de respuesta no cambió.
    await expect(form.getByRole('button', { name: 'Enviar por correo' })).toBeVisible();
    await expect(form).toContainText('Respondemos en 48 horas.');
  });
});

test.describe('datos para buscadores y redes', () => {
  // Auditoría S3.
  test('ficha de bebida: producto con dirección, referencia, oferta y envío reales', async ({ page }) => {
    for (const slug of DRINKS) {
      await page.goto(`/bebidas/${slug}`);
      const url = `${DOMAIN}/bebidas/${slug}`;
      const name = (await page.locator('h1').textContent())!.trim();
      const nodes = await ldNodes(page);
      const product = ldNode(nodes, 'Product')!;
      expect(product, slug).toMatchObject({
        name,
        url,
        sku: slug,
        brand: { '@type': 'Brand', name: 'Blend' },
        offers: {
          '@type': 'Offer',
          url,
          price: lata(slug).price,
          priceCurrency: 'COP',
          availability: 'https://schema.org/InStock',
          itemCondition: 'https://schema.org/NewCondition',
          shippingDetails: {
            shippingRate: { '@type': 'MonetaryAmount', value: DELIVERY_FEE, currency: 'COP' },
            shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'CO', addressRegion: 'Quindío' },
          },
        },
      });
      // Nada inventado: sin reseñas, sin política de devoluciones y sin tiempos de entrega.
      expect(Object.keys(product), slug).not.toEqual(expect.arrayContaining(['aggregateRating']));
      expect(product.review, slug).toBeUndefined();
      expect(product.offers.hasMerchantReturnPolicy, slug).toBeUndefined();
      expect(product.offers.shippingDetails.deliveryTime, slug).toBeUndefined();

      // La ruta de navegación publicada es la misma que se ve.
      expect(ldNode(nodes, 'BreadcrumbList')!.itemListElement.map((i: { position: number; name: string; item: string }) => [i.position, i.name, i.item])).toEqual([
        [1, 'Inicio', `${DOMAIN}/`],
        [2, 'Bebidas', `${DOMAIN}/bebidas`],
        [3, name, url],
      ]);
    }
  });

  test('ficha de bebida: al compartirla sale como producto, con precio y una foto horizontal que existe', async ({ request }) => {
    for (const slug of DRINKS) {
      const html = await pageHtml(request, `/bebidas/${slug}`);
      expect(meta(html, 'og:type'), slug).toBe('product');
      expect(meta(html, 'product:price:amount'), slug).toBe(String(lata(slug).price));
      expect(meta(html, 'product:price:currency'), slug).toBe('COP');
      expect(meta(html, 'og:image:alt')!.length, slug).toBeGreaterThan(10);
      // La foto es de verdad de 1200 × 630, como se declara (auditoría F5: nada de recortes verticales).
      const image = meta(html, 'og:image')!;
      expect(image, slug).toMatch(new RegExp(`^${DOMAIN}/`));
      expect([meta(html, 'og:image:width'), meta(html, 'og:image:height')], slug).toEqual(['1200', '630']);
      const res = await request.get(local(image));
      expect(res.status(), image).toBe(200);
      expect(jpegSize(await res.body()), image).toEqual([1200, 630]);
      // Los datos del producto llevan su propia foto (la misma, salvo en las fotos recortadas sin fondo), y existe.
      const photo = ldNode(ldNodesOf(html), 'Product')!.image as string;
      expect((await request.get(local(photo))).status(), photo).toBe(200);
    }
  });

  test('inicio: el negocio con su logo, contacto y los municipios donde entrega', async ({ page, request }) => {
    await page.goto('/');
    const nodes = await ldNodes(page);
    const org = ldNode(nodes, 'Organization')!;
    expect(org).toMatchObject({
      name: 'Blend',
      url: `${DOMAIN}/`,
      email: 'ventas@univerxoblend.com',
      telephone: '+573113667282',
      address: { addressLocality: 'Armenia', addressRegion: 'Quindío', addressCountry: 'CO' },
    });
    expect(org.areaServed.map((a: { name: string }) => a.name)).toEqual(seed().delivery.cities.map((city) => `${city}, Quindío`));
    for (const image of [org.logo, org.image]) expect((await request.get(local(image))).status(), image).toBe(200);
    // Sin horarios ni dirección exacta: Blend no tiene local abierto al público.
    expect(org.openingHours ?? org.openingHoursSpecification).toBeUndefined();
    expect(org.address.streetAddress).toBeUndefined();
    expect(ldNode(nodes, 'WebSite')).toMatchObject({ url: `${DOMAIN}/`, inLanguage: 'es-CO', publisher: { '@id': org['@id'] } });
  });

  test('catálogo: la lista de bebidas publicada es la que se ve', async ({ page }) => {
    await page.goto('/bebidas');
    const names = (await page.locator('#todas .drink-card .drink-card-name').allTextContents()).map((n) => n.trim());
    expect(names).toHaveLength(DRINKS.length);
    const list = ldNode(await ldNodes(page), 'ItemList')!;
    expect(list.numberOfItems).toBe(DRINKS.length);
    expect(list.itemListElement.map((i: { position: number; name: string; url: string }) => [i.position, i.name, i.url])).toEqual(
      names.map((name, i) => [i + 1, name, `${DOMAIN}/bebidas/${DRINKS[i]}`]),
    );
  });

  test('ayuda: las preguntas publicadas son las mismas que se leen en la página', async ({ page }) => {
    await page.goto('/ayuda');
    const visible = await page.locator('main details').evaluateAll((items) =>
      items.map((d) => [...d.children].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())),
    );
    expect(visible.length).toBeGreaterThan(10);
    const faq = ldNode(await ldNodes(page), 'FAQPage')!;
    const published = faq.mainEntity.map((q: { name: string; acceptedAnswer: { text: string } }) => [q.name, q.acceptedAnswer.text].map((t) => t.replace(/\s+/g, ' ').trim()));
    expect(published).toEqual(visible);
  });

  // Auditoría S6: una sola forma de escribir cada dirección (sin barra final), igual en todas partes.
  test('la dirección canónica, la de compartir y la del sitemap coinciden', async ({ request }) => {
    for (const path of PAGES) {
      const html = await pageHtml(request, path);
      const canonical = html.match(/<link rel="canonical" href="([^"]*)"/)?.[1];
      expect(canonical, path).toBe(`${DOMAIN}${path}`);
      expect(meta(html, 'og:url'), path).toBe(canonical);
    }
    const xml = await pageHtml(request, '/sitemap-0.xml');
    const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    expect(locs.length).toBeGreaterThanOrEqual(10);
    for (const loc of locs) {
      expect(loc === `${DOMAIN}/` || !loc.endsWith('/'), `${loc} sin barra final`).toBe(true);
      const html = await pageHtml(request, loc.slice(DOMAIN.length) || '/');
      expect(html.match(/<link rel="canonical" href="([^"]*)"/)?.[1], loc).toBe(loc);
    }
    // Cada dirección trae su fecha de actualización.
    expect(xml.match(/<lastmod>/g)?.length).toBe(locs.length);
  });

  // Auditoría S7.
  test('iconos y manifiesto: existen y tienen el tamaño que declaran', async ({ page, request }) => {
    await page.goto('/');
    await expect(page.locator('head link[rel="icon"][href="/favicon.ico"]')).toHaveCount(1);
    await expect(page.locator('head link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute('href', '/favicon.svg');
    await expect(page.locator('head link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/apple-touch-icon.png');
    await expect(page.locator('head link[rel="manifest"]')).toHaveAttribute('href', '/site.webmanifest');

    const pngSide = async (path: string) => {
      const res = await request.get(`${SITE_ORIGIN}${path}`);
      expect(res.status(), path).toBe(200);
      const file = await res.body();
      expect(file.subarray(1, 4).toString('latin1'), path).toBe('PNG');
      return [file.readUInt32BE(16), file.readUInt32BE(20)];
    };
    expect(await pngSide('/apple-touch-icon.png')).toEqual([180, 180]);

    const ico = await request.get(`${SITE_ORIGIN}/favicon.ico`);
    expect(ico.status()).toBe(200);
    // Cabecera de un .ico: 0, 0, 1, 0.
    expect([...(await ico.body()).subarray(0, 4)]).toEqual([0, 0, 1, 0]);

    const manifest = JSON.parse(await pageHtml(request, '/site.webmanifest'));
    expect(manifest).toMatchObject({ name: 'Blend', lang: 'es-CO', start_url: '/' });
    for (const icon of manifest.icons as { src: string; sizes: string; type: string }[]) {
      if (icon.type !== 'image/png') {
        expect((await request.get(`${SITE_ORIGIN}${icon.src}`)).status(), icon.src).toBe(200);
        continue;
      }
      const [w, h] = await pngSide(icon.src);
      expect(`${w}x${h}`, icon.src).toBe(icon.sizes);
    }
  });
});
