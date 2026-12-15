// Revisión de producción (solo lectura): que la web, la API y el panel respondan y cuadren entre sí.
// No crea pedidos ni toca datos. Correr con: npm run test:prod
import { expect, test } from '@playwright/test';

const WEB = process.env.BLEND_PROD_WEB ?? 'https://www.univerxoblend.com';
const API = process.env.BLEND_PROD_API ?? 'https://api.univerxoblend.com';
const ADMIN = process.env.BLEND_PROD_ADMIN ?? 'https://admin.univerxoblend.com';

type Catalog = {
  products: { slug: string; type: string; name: string; card?: { src: string }; variants: { id: string; name: string; price: number }[] }[];
  bundles: { slug: string; name: string; price: number; size: number; variantIds: string[] }[];
  delivery: { fee: number | null; cities: string[] };
};
const catalog = async (request: import('@playwright/test').APIRequestContext) => (await (await request.get(`${API}/api/catalog`)).json()) as Catalog;

test.describe('producción: web', () => {
  for (const path of ['/', '/bebidas', '/combos', '/digital', '/carrito', '/nosotros', '/negocios', '/ayuda', '/terminos', '/privacidad']) {
    test(`la página ${path} carga`, async ({ request }) => {
      const res = await request.get(`${WEB}${path}`);
      expect(res.status()).toBe(200);
      const html = await res.text();
      expect(html).toMatch(/<html lang="es(-CO)?"/);
      expect(html).toMatch(/<title>[^<]{5,}<\/title>/);
    });
  }

  test('el dominio sin www redirige a la web', async ({ request }) => {
    const res = await request.get(WEB.replace('://www.', '://'), { maxRedirects: 0 });
    expect([301, 308]).toContain(res.status());
    expect(res.headers().location).toContain(new URL(WEB).host);
  });

  test('una ruta que no existe responde 404', async ({ request }) => {
    expect((await request.get(`${WEB}/esta-pagina-no-existe`)).status()).toBe(404);
  });

  test('cada bebida publicada en el panel tiene su página en la web', async ({ request }) => {
    const { products } = await catalog(request);
    for (const p of products.filter((x) => x.type === 'drink')) {
      const res = await request.get(`${WEB}/bebidas/${p.slug}`);
      expect(res.status(), `/bebidas/${p.slug} (si falla: falta pulsar "Publicar" en el panel)`).toBe(200);
    }
  });
});

test.describe('producción: API', () => {
  test('la API está viva y conectada a la base de datos', async ({ request }) => {
    const res = await request.get(`${API}/healthz`);
    expect(res.status()).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  test('el catálogo trae productos con precio, foto y domicilio configurado', async ({ request }) => {
    const c = await catalog(request);
    expect(c.products.length).toBeGreaterThan(0);
    for (const p of c.products) {
      expect(p.variants.length, `${p.slug} sin presentaciones`).toBeGreaterThan(0);
      for (const v of p.variants) expect(v.price, `${p.slug} · ${v.name}`).toBeGreaterThan(0);
      expect(p.card?.src, `${p.slug} sin foto`).toBeTruthy();
    }
    for (const b of c.bundles) {
      expect(b.price, b.slug).toBeGreaterThan(0);
      expect(b.variantIds.length, `${b.slug} sin sabores`).toBeGreaterThan(0);
    }
    // Sin precio de domicilio las bebidas no se pueden pagar en línea.
    expect(c.delivery.fee, 'precio del domicilio').toBeGreaterThan(0);
    expect(c.delivery.cities.length).toBeGreaterThan(0);
  });

  test('las fotos del catálogo cargan', async ({ request }) => {
    const { products } = await catalog(request);
    for (const p of products) {
      const res = await request.get(p.card!.src);
      expect(res.status(), `foto de ${p.slug}`).toBe(200);
      expect(res.headers()['content-type']).toMatch(/^image\//);
    }
  });

  test('hay stock para vender (avisa qué está agotado)', async ({ request }) => {
    const c = await catalog(request);
    const { stock } = (await (await request.get(`${API}/api/stock`)).json()) as { stock: Record<string, number | null> };
    const agotados = c.products.flatMap((p) => p.variants.filter((v) => stock[v.id] === 0).map((v) => `${p.name} · ${v.name}`));
    expect(agotados, 'presentaciones agotadas').toEqual([]);
  });

  test('solo la web puede leer la API desde un navegador (CORS)', async ({ request }) => {
    const ok = await request.get(`${API}/api/catalog`, { headers: { origin: WEB } });
    expect(ok.headers()['access-control-allow-origin']).toBe(WEB);
    const other = await request.get(`${API}/api/catalog`, { headers: { origin: 'https://otro-sitio.example' } });
    expect(other.headers()['access-control-allow-origin']).toBeUndefined();
  });
});

test.describe('producción: panel', () => {
  test('el panel pide iniciar sesión', async ({ request }) => {
    const res = await request.get(`${ADMIN}/admin`, { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers().location).toContain('/admin/login');
    const login = await request.get(`${ADMIN}/admin/login`);
    expect(login.status()).toBe(200);
    expect(await login.text()).toContain('password');
  });

  test('cabeceras de seguridad del panel', async ({ request }) => {
    const h = (await request.get(`${ADMIN}/admin/login`)).headers();
    expect(h['strict-transport-security']).toContain('max-age=');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['content-security-policy']).toContain("default-src 'self'");
    expect(h['x-robots-tag']).toContain('noindex');
  });

  test('cada dominio solo sirve lo suyo', async ({ request }) => {
    expect((await request.get(`${API}/admin/login`)).status()).toBe(404);
    expect((await request.get(`${ADMIN}/api/catalog`)).status()).toBe(404);
  });
});
