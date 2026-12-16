// Páginas de la tienda: todas cargan limpias (sin errores ni peticiones rotas), tienen lo básico
// de SEO y accesibilidad, y ningún enlace interno del sitio compilado está roto.
import { hostname } from 'node:os';
import type { APIRequestContext } from '@playwright/test';
import { PORTS, SITE_ORIGIN } from '../setup/env';
import { basicA11yProblems, brokenImages, expect, isLocalUrl, test, watchPage } from '../helpers/web';

const DRINKS = ['detox', 'pink-cloud', 'sunset', 'latte-ice', 'americano-ice'];

// Ruta → texto del h1 (confirma que se sirvió la página correcta).
const PAGES: { path: string; h1: RegExp; title: RegExp }[] = [
  { path: '/', h1: /\S/, title: /^Blend · / },
  { path: '/bebidas', h1: /Cinco latas frías/, title: /^Bebidas en lata sin azúcar añadida · Blend Armenia$/ },
  { path: '/bebidas/detox', h1: /^Detox$/, title: /^Detox: bebida de .+ · Blend$/ },
  { path: '/bebidas/pink-cloud', h1: /^Pink Cloud$/, title: /^Pink Cloud: bebida de .+ · Blend$/ },
  { path: '/bebidas/sunset', h1: /^Sunset$/, title: /^Sunset: bebida de .+ · Blend$/ },
  { path: '/bebidas/latte-ice', h1: /^Latte Ice$/, title: /^Latte Ice: café frío con leche en lata · Blend$/ },
  { path: '/bebidas/americano-ice', h1: /^Americano Ice$/, title: /^Americano Ice: café frío en lata · Blend$/ },
  { path: '/combos', h1: /^Arma tu combo/, title: /^Combos y six packs de bebidas Blend: arma el tuyo$/ },
  { path: '/digital', h1: /formato digital/, title: /Blend Digital/ },
  { path: '/digital/borrador-01', h1: /Título del e-book uno/, title: /Blend Digital$/ },
  { path: '/carrito', h1: /^Carrito$/, title: /^Tu carrito · Blend$/ },
  { path: '/pedido', h1: /No encontramos tu pedido/, title: /^Tu pedido · Blend$/ },
  { path: '/nosotros', h1: /Esto es Blend/, title: /^Nosotros: la historia de Katherine y Simón · Blend$/ },
  { path: '/negocios', h1: /^Vende Blend en tu café, estudio o tienda/, title: /^Vende Blend en tu café, estudio o tienda · Armenia$/ },
  { path: '/ayuda', h1: /En qué te ayudamos/, title: /^Ayuda: domicilio, pagos y e-books · Blend$/ },
  { path: '/privacidad', h1: /^Política de privacidad$/, title: /^Política de privacidad · Blend$/ },
  { path: '/terminos', h1: /^Términos y condiciones$/, title: /^Términos y condiciones · Blend$/ },
  { path: '/brand', h1: /Líquido y papel/, title: /Brand board/ },
];

test.describe('entorno de pruebas', () => {
  test('el navegador de pruebas no tiene salida a internet: solo resuelve localhost', async ({ page, external }) => {
    // El nombre de esta misma máquina se resuelve sin internet; si el navegador no lo encuentra,
    // la regla que deja pasar solo "localhost" está activa (y ningún dominio real es alcanzable).
    const url = `http://${hostname().toLowerCase()}:${PORTS.web}/`;
    const error = await page.goto(url).then(() => null, (err: Error) => err);
    expect(error?.message ?? 'la página cargó').toContain('ERR_NAME_NOT_RESOLVED');
    // El intento queda anotado (así lo detectan las demás pruebas si una página pide algo de fuera).
    expect(external).toEqual([url]);
    // localhost sigue funcionando.
    expect((await page.goto('/'))!.status()).toBe(200);
  });
});

test.describe('páginas: cargan limpias', () => {
  for (const p of PAGES) {
    test(`${p.path} responde 200, con un h1, título, descripción e imágenes`, async ({ page, external }) => {
      const watch = watchPage(page);
      const res = await page.goto(p.path);
      expect(res!.status()).toBe(200);

      await expect(page.locator('html')).toHaveAttribute('lang', /^es(-|$)/);
      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('h1')).toHaveText(p.h1);
      await expect(page).toHaveTitle(p.title);
      const description = await page.locator('head meta[name="description"]').getAttribute('content');
      expect((description ?? '').trim().length, 'meta description').toBeGreaterThan(15);
      await expect(page.locator('head meta[name="viewport"]')).toHaveAttribute('content', /width=device-width/);
      await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', /^https:\/\/www\.univerxoblend\.com\//);

      // El contenido principal existe y el enlace "saltar al contenido" apunta a él.
      await expect(page.locator('main#contenido')).toBeVisible();
      await expect(page.locator('a.skip-link')).toHaveAttribute('href', '#contenido');

      // Los enlaces que abren otra pestaña no le dan control de esta a la otra página.
      const unsafe = await page.locator('a[target="_blank"]:not([rel~="noopener"])').count();
      expect(unsafe, 'enlaces target=_blank sin rel=noopener').toBe(0);
      // Toda imagen de contenido declara su texto alternativo (vacío si es decorativa).
      expect(await page.locator('img:not([alt])').count(), 'imágenes sin atributo alt').toBe(0);
      expect(await basicA11yProblems(page), 'accesibilidad básica').toEqual([]);
      // Los datos estructurados para buscadores, si los hay, son JSON válido de schema.org.
      for (const block of await page.locator('script[type="application/ld+json"]').allTextContents()) {
        expect(JSON.parse(block)['@context']).toBe('https://schema.org');
      }

      expect(await brokenImages(page), 'imágenes que no cargaron').toEqual([]);
      await page.waitForLoadState('networkidle');
      expect(watch.problems(), 'errores de consola o de red').toEqual([]);
      expect(external, 'peticiones a otros servidores').toEqual([]);
    });
  }

  test('cada página tiene su propio título y descripción', async ({ request }) => {
    const titles = new Map<string, string>();
    const descriptions = new Map<string, string>();
    for (const p of PAGES) {
      const html = await (await request.get(`${SITE_ORIGIN}${p.path}`)).text();
      const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
      const description = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
      expect(titles.get(title), `título repetido: "${title}" en ${p.path}`).toBeUndefined();
      expect(descriptions.get(description), `descripción repetida en ${p.path}`).toBeUndefined();
      titles.set(title, p.path);
      descriptions.set(description, p.path);
    }
  });

  test('las páginas internas o de compra no se indexan y las públicas sí', async ({ request }) => {
    const robots = async (path: string) => /<meta name="robots" content="noindex"/.test(await (await request.get(`${SITE_ORIGIN}${path}`)).text());
    for (const path of ['/carrito', '/pedido']) expect(await robots(path), `${path} lleva noindex`).toBe(true);
    for (const path of ['/', '/bebidas', '/bebidas/detox', '/combos', '/digital', '/digital/borrador-01', '/nosotros', '/negocios', '/ayuda']) {
      expect(await robots(path), `${path} se puede indexar`).toBe(false);
    }
  });
});

// ── Rastreo del sitio compilado ────────────────────────────────────────────

type Crawl = {
  pages: Map<string, { status: number; from: string; html: string }>;
  assets: Map<string, { status: number; from: string }>;
  anchors: { page: string; fragment: string; from: string }[];
  externals: Set<string>;
};

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&#x26;/gi, '&');

// Enlaces y recursos que nombra un HTML: href/src/poster, srcset y url(...) de los estilos.
function references(html: string): { links: string[]; assets: string[] } {
  const links: string[] = [];
  const assets: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*?\bhref="([^"]*)"/g)) links.push(decode(m[1]));
  for (const m of html.matchAll(/<(?:link|script|img|source|video|audio|iframe)\b[^>]*?\b(?:href|src|poster)="([^"]*)"/g)) {
    // La dirección canónica es un dato para buscadores (apunta al dominio real): no es un recurso que se cargue.
    if (!/^<link\b[^>]*\brel="canonical"/.test(m[0])) assets.push(decode(m[1]));
  }
  for (const m of html.matchAll(/\bsrcset="([^"]*)"/g)) {
    for (const part of decode(m[1]).split(',')) {
      const url = part.trim().split(/\s+/)[0];
      if (url) assets.push(url);
    }
  }
  for (const m of html.matchAll(/url\((['"]?)([^'")]+)\1\)/g)) assets.push(decode(m[2]));
  return { links, assets };
}

async function crawl(request: APIRequestContext, start = '/'): Promise<Crawl> {
  const out: Crawl = { pages: new Map(), assets: new Map(), anchors: [], externals: new Set() };
  const queue: { path: string; from: string }[] = [{ path: start, from: '(inicio)' }];
  const queued = new Set([start]);
  const pendingAssets = new Map<string, string>();

  while (queue.length) {
    const { path, from } = queue.shift()!;
    const res = await request.get(`${SITE_ORIGIN}${path}`);
    const html = (res.headers()['content-type'] ?? '').includes('text/html') ? await res.text() : '';
    out.pages.set(path, { status: res.status(), from, html });
    if (!html || res.status() !== 200) continue;

    const { links, assets } = references(html);
    for (const raw of links) {
      if (/^(mailto|tel|sms):/.test(raw)) continue;
      const url = new URL(raw, `${SITE_ORIGIN}${path}`);
      if (url.origin !== SITE_ORIGIN) {
        out.externals.add(url.origin);
        continue;
      }
      const target = url.pathname.replace(/(.)\/$/, '$1');
      if (url.hash.length > 1) out.anchors.push({ page: target, fragment: decodeURIComponent(url.hash.slice(1)), from: path });
      if (!queued.has(target)) {
        queued.add(target);
        queue.push({ path: target, from: path });
      }
    }
    for (const raw of assets) {
      if (/^(data|blob):/.test(raw) || raw.startsWith('#')) continue;
      const url = new URL(raw, `${SITE_ORIGIN}${path}`);
      if (url.origin !== SITE_ORIGIN) {
        out.externals.add(url.origin);
        continue;
      }
      if (!pendingAssets.has(url.pathname)) pendingAssets.set(url.pathname, path);
    }
  }

  // Los recursos (imágenes, fuentes, scripts) se piden de a varios a la vez.
  const list = [...pendingAssets];
  for (let i = 0; i < list.length; i += 12) {
    await Promise.all(
      list.slice(i, i + 12).map(async ([asset, from]) => {
        // Los enlaces a páginas que también aparecen como recurso ya se revisaron arriba.
        if (out.pages.has(asset)) return;
        const res = await request.get(`${SITE_ORIGIN}${asset}`);
        out.assets.set(asset, { status: res.status(), from });
      }),
    );
  }
  return out;
}

test.describe('rastreo del sitio', () => {
  let site: Crawl;
  test.beforeAll(async ({ request }) => {
    site = await crawl(request);
  });

  test('ningún enlace interno está roto', async () => {
    const broken = [...site.pages].filter(([, p]) => p.status !== 200).map(([path, p]) => `${path} → ${p.status} (enlazada desde ${p.from})`);
    expect(broken).toEqual([]);
    expect(site.pages.size).toBeGreaterThanOrEqual(15);
  });

  test('desde el inicio se llega a todas las páginas de la tienda', async () => {
    const reached = [...site.pages.keys()];
    const expected = ['/', '/bebidas', ...DRINKS.map((d) => `/bebidas/${d}`), '/combos', '/digital', '/digital/borrador-01', '/carrito', '/nosotros', '/negocios', '/ayuda', '/privacidad', '/terminos'];
    expect(reached).toEqual(expect.arrayContaining(expected));
    // La página interna de marca y la de retorno del pago no se enlazan desde la tienda.
    expect(reached).not.toContain('/brand');
    expect(reached).not.toContain('/pedido');
  });

  test('imágenes, fuentes y scripts que nombran las páginas existen', async () => {
    const broken = [...site.assets].filter(([, a]) => a.status !== 200).map(([path, a]) => `${path} → ${a.status} (en ${a.from})`);
    expect(broken).toEqual([]);
    expect(site.assets.size).toBeGreaterThan(50);
  });

  test('las anclas (#seccion) apuntan a algo que existe', async () => {
    const missing = site.anchors
      .filter((a) => {
        const html = site.pages.get(a.page)?.html ?? '';
        return !new RegExp(`\\bid="${a.fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(html);
      })
      .map((a) => `${a.page}#${a.fragment} (enlazada desde ${a.from})`);
    expect([...new Set(missing)]).toEqual([]);
  });

  test('los enlaces externos son solo WhatsApp e Instagram', async () => {
    expect([...site.externals].sort()).toEqual(['https://instagram.com', 'https://wa.me']);
    // Y son eso: enlaces. Nada del sitio se carga desde otro servidor.
    expect([...site.externals].every((origin) => !isLocalUrl(origin))).toBe(true);
  });

  test('sitemap y robots.txt: solo páginas públicas que existen', async ({ request }) => {
    const robots = await request.get(`${SITE_ORIGIN}/robots.txt`);
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toContain('Sitemap: https://www.univerxoblend.com/sitemap-index.xml');

    const index = await (await request.get(`${SITE_ORIGIN}/sitemap-index.xml`)).text();
    expect(index).toContain('https://www.univerxoblend.com/sitemap-0.xml');
    const xml = await (await request.get(`${SITE_ORIGIN}/sitemap-0.xml`)).text();
    const paths = [...xml.matchAll(/<loc>https:\/\/www\.univerxoblend\.com([^<]*)<\/loc>/g)].map((m) => m[1].replace(/(.)\/$/, '$1'));
    expect(paths).toEqual(expect.arrayContaining(['/', '/bebidas', '/bebidas/detox', '/combos', '/digital', '/digital/borrador-01', '/nosotros', '/negocios', '/ayuda']));
    for (const hidden of ['/carrito', '/pedido', '/brand', '/terminos', '/privacidad']) expect(paths, `${hidden} fuera del sitemap`).not.toContain(hidden);
    // Cada dirección del sitemap existe en el sitio compilado (se pide a la copia local, no al dominio real).
    for (const path of paths) expect((await request.get(`${SITE_ORIGIN}${path}`)).status(), path).toBe(200);
  });
});

test.describe('página 404', () => {
  test('una ruta que no existe responde 404 con la página de error y salidas', async ({ page }) => {
    const watch = watchPage(page);
    const res = await page.goto('/esta-pagina-no-existe');
    expect(res!.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Esta página se nos derramó.');
    await expect(page).toHaveTitle('Página no encontrada · Blend');
    await expect(page.locator('head meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    await expect(page.getByRole('link', { name: 'Ver las bebidas' })).toHaveAttribute('href', '/bebidas');
    await expect(page.getByRole('link', { name: 'Ver los e-books' })).toHaveAttribute('href', '/digital');
    // El único "error" esperado es el propio 404 del documento.
    expect(watch.pageErrors).toEqual([]);
    expect(watch.badResponses).toEqual([`404 ${SITE_ORIGIN}/esta-pagina-no-existe`]);

    await page.getByRole('link', { name: 'Volver al inicio' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/`);
    await expect(page.locator('h1')).toBeVisible();
  });

  test('rutas de productos que no existen también dan 404', async ({ page }) => {
    for (const path of ['/bebidas/no-existe', '/digital/no-existe', '/combos/no-existe']) {
      const res = await page.goto(path);
      expect(res!.status(), path).toBe(404);
      await expect(page.locator('h1')).toHaveText('Esta página se nos derramó.');
    }
  });
});

test.describe('navegación', () => {
  test('el menú principal lleva a cada sección y marca la actual', async ({ page }) => {
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Principal' });
    const sections: [string, string][] = [
      ['Bebidas', '/bebidas'],
      ['Combos', '/combos'],
      ['E-books', '/digital'],
      ['Nosotros', '/nosotros'],
      ['Negocios', '/negocios'],
    ];
    for (const [label, path] of sections) {
      const link = nav.locator(`a[href="${path}"]`);
      await expect(link).toHaveText(label);
      await link.click();
      await expect(page).toHaveURL(`${SITE_ORIGIN}${path}`);
      await expect(link).toHaveAttribute('aria-current', 'page');
      // El "♥" que marca la sección actual es un adorno (CSS): un lector de pantalla lee solo el nombre.
      await expect(link).toHaveAccessibleName(label);
      await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
      await expect(page.locator('h1')).toBeVisible();
    }
    await page.getByRole('link', { name: 'Blend, ir al inicio' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/`);
  });

  test('del catálogo a la ficha de cada bebida', async ({ page }) => {
    await page.goto('/bebidas');
    const grid = page.locator('#todas');
    await expect(grid.locator('.drink-card')).toHaveCount(5);
    await grid.locator('.drink-card', { hasText: 'Pink Cloud' }).getByRole('link').click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas/pink-cloud`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pink Cloud');
    // Y de vuelta por la miga de pan.
    await page.getByRole('navigation', { name: 'Ruta' }).getByRole('link', { name: 'Bebidas' }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/bebidas`);
  });

  test('el pie enlaza ayuda, términos y privacidad', async ({ page }) => {
    await page.goto('/');
    const footer = page.locator('footer');
    await footer.getByRole('link', { name: 'Privacidad', exact: true }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/privacidad`);
    await page.locator('footer').getByRole('link', { name: 'Términos', exact: true }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/terminos`);
    await page.locator('footer').getByRole('link', { name: 'Ayuda', exact: true }).click();
    await expect(page).toHaveURL(`${SITE_ORIGIN}/ayuda`);
  });
});
