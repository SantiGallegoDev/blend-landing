// API pública que consume la web: salud, catálogo, stock, fotos, CORS y cabeceras.
import { expect, test } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, EBOOK_SLUG, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { lata, seed, sixPack } from '../helpers/shop';

test.describe('API pública', () => {
  test('healthz responde ok con la base de datos disponible', async ({ request }) => {
    const res = await request.get(`${API_ORIGIN}/healthz`);
    expect(res.status()).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  test('catálogo: solo lo publicado, con variantes, combos y domicilio', async ({ request }) => {
    const res = await request.get(`${API_ORIGIN}/api/catalog`);
    expect(res.status()).toBe(200);
    expect(res.headers()['cache-control']).toBe('public, max-age=60');
    const body = await res.json();

    const slugs = body.products.map((p: any) => p.slug);
    expect(slugs).toEqual(expect.arrayContaining(['detox', 'pink-cloud', 'sunset', 'latte-ice', 'americano-ice', EBOOK_SLUG]));
    // Los e-books en borrador no salen.
    expect(slugs).not.toContain('borrador-02');
    expect(slugs).not.toContain('borrador-03');

    const detox = body.products.find((p: any) => p.slug === 'detox');
    expect(detox).toMatchObject({ type: 'drink', name: 'Detox', line: 'flow', volume: '330 ml' });
    expect(detox.variants).toEqual([
      { id: expect.any(String), name: 'Lata 330 ml', price: 10000, trackStock: true },
      { id: expect.any(String), name: '1 litro', price: 25000, trackStock: true },
    ]);
    expect(detox.card.src).toMatch(new RegExp(`^${API_ORIGIN}/media/[\\w-]+\\.(webp|png)$`));
    expect(detox.hero).toBeTruthy();
    expect(detox.ingredients.length).toBeGreaterThan(0);

    const combo = body.bundles.find((b: any) => b.slug === 'six-pack-flow');
    expect(combo).toMatchObject({ name: 'Six pack Flow', size: 6, price: 42000, pricing: 'fixed' });
    // Entran las latas de los tres sabores Flow, no los litros ni los cafés.
    expect([...combo.variantIds].sort()).toEqual(['detox', 'pink-cloud', 'sunset'].map((s) => lata(s).id).sort());

    expect(body.delivery.fee).toBe(DELIVERY_FEE);
    expect(body.delivery.cities).toHaveLength(12);
    expect(body.delivery.cities).toContain('Armenia');
  });

  test('catálogo: nunca expone el archivo privado del e-book ni el stock real', async ({ request }) => {
    const text = await (await request.get(`${API_ORIGIN}/api/catalog`)).text();
    expect(text).not.toContain('private/ebooks');
    expect(text).not.toMatch(/file_?[kK]ey|fileName|file_name/);
    expect(text).not.toMatch(/"stock"/);
    const ebook = JSON.parse(text).products.find((p: any) => p.slug === EBOOK_SLUG);
    expect(ebook).toMatchObject({ type: 'ebook', variants: [{ name: 'PDF', price: seed().ebook.price, trackStock: false }] });
  });

  test('fotos del catálogo: se sirven desde /media con caché larga', async ({ request }) => {
    const catalog = await (await request.get(`${API_ORIGIN}/api/catalog`)).json();
    const photo = catalog.products.find((p: any) => p.slug === 'sunset').card.src as string;
    const res = await request.get(photo);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^image\/(webp|png)$/);
    expect(res.headers()['cache-control']).toContain('immutable');
    expect((await res.body()).byteLength).toBeGreaterThan(1000);
  });

  test('/media no sirve archivos privados ni claves raras', async ({ request }) => {
    const [row] = await db.grants('00000000-0000-0000-0000-000000000000').catch(() => []);
    expect(row).toBeUndefined();
    for (const path of ['/media/no-existe.webp', '/media/archivo.pdf', '/media/..%2Fprivate%2Febooks%2Fx.pdf', '/media/']) {
      const res = await request.get(`${API_ORIGIN}${path}`);
      expect(res.status(), path).toBe(404);
    }
  });

  test('stock en vivo: tope de 20 unidades y null si no lleva inventario', async ({ request }) => {
    const res = await request.get(`${API_ORIGIN}/api/stock`);
    expect(res.status()).toBe(200);
    expect(res.headers()['cache-control']).toBe('public, max-age=15');
    const { stock } = await res.json();
    const detox = lata('detox');
    const real = await db.stock(detox.id);
    expect(stock[detox.id]).toBe(Math.min(real, 20));
    expect(stock[seed().ebook.variantId]).toBeNull();
    // Los borradores no aparecen.
    const drafts = seed().variants.filter((v) => ['borrador-02', 'borrador-03'].includes(v.slug));
    for (const d of drafts) expect(stock).not.toHaveProperty(d.id);
  });

  test('stock en vivo: una variante agotada llega en 0', async ({ request }) => {
    const v = lata('americano-ice');
    const before = await db.stock(v.id);
    await db.setStock(v.id, 0);
    try {
      const { stock } = await (await request.get(`${API_ORIGIN}/api/stock`)).json();
      expect(stock[v.id]).toBe(0);
    } finally {
      await db.setStock(v.id, before);
    }
  });

  test('CORS: solo la web puede leer la API desde un navegador', async ({ request }) => {
    for (const path of ['/api/catalog', '/api/stock']) {
      const ok = await request.get(`${API_ORIGIN}${path}`, { headers: { origin: SITE_ORIGIN } });
      expect(ok.headers()['access-control-allow-origin'], path).toBe(SITE_ORIGIN);
      const other = await request.get(`${API_ORIGIN}${path}`, { headers: { origin: 'https://sitio-ajeno.example' } });
      expect(other.headers()['access-control-allow-origin'], path).toBeUndefined();
    }
    const preflight = await request.fetch(`${API_ORIGIN}/api/checkout`, { method: 'OPTIONS', headers: { origin: SITE_ORIGIN, 'access-control-request-method': 'POST' } });
    expect(preflight.status()).toBe(204);
    expect(preflight.headers()['access-control-allow-origin']).toBe(SITE_ORIGIN);
    expect(preflight.headers()['access-control-allow-methods']).toContain('POST');
  });

  test('cabeceras de seguridad en las respuestas de la API', async ({ request }) => {
    const h = (await request.get(`${API_ORIGIN}/api/stock`)).headers();
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['referrer-policy']).toBe('no-referrer');
  });

  test('rutas desconocidas responden 404 y el robots del backend bloquea todo', async ({ request }) => {
    for (const path of ['/api/no-existe', '/cualquier-cosa', '/api/orders', '/.env']) {
      expect((await request.get(`${API_ORIGIN}${path}`)).status(), path).toBe(404);
    }
    const robots = await request.get(`${API_ORIGIN}/robots.txt`);
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toMatch(/Disallow:\s*\//);
  });

  test('el six pack de la base coincide con el del catálogo sembrado', async () => {
    expect(sixPack()).toMatchObject({ size: 6, price: 42000 });
    expect(sixPack().variantIds).toHaveLength(3);
  });
});
