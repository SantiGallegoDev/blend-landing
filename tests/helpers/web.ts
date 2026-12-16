// Ayudantes de las pruebas de la tienda web (las que usan el navegador).
// Importa `test` y `expect` desde aquí: el `test` de este archivo deja al navegador sin salida a
// internet (solo resuelve localhost: web, backend y simuladores), limpia los límites de intentos
// antes de cada prueba y devuelve el stock a como estaba al terminar.
import { expect, test as base, type Locator, type Page, type Request } from '@playwright/test';
import { API_ORIGIN, INITIAL_STOCK, MOCKS_ORIGIN, SITE_ORIGIN } from '../setup/env';
import { db, sql } from './db';

export { expect };

export const CART_KEY = 'blend.cart.v1';
export type WebCart = {
  items: { variantId: string; qty: number }[];
  bundles: { key: string; bundleId: string; picks: { variantId: string; qty: number }[] }[];
};

const LOCAL_ORIGINS = [SITE_ORIGIN, API_ORIGIN, MOCKS_ORIGIN];
export const isLocalUrl = (url: string) => /^(data|blob|about):/.test(url) || LOCAL_ORIGINS.some((o) => url === o || url.startsWith(`${o}/`));

// Stock actual de todas las variantes con inventario.
export async function stockSnapshot(): Promise<Map<string, number>> {
  const rows = await sql<{ id: string; stock: number }[]>`select id, stock from variant where track_stock`;
  return new Map(rows.map((r) => [r.id, r.stock]));
}

// Devuelve el stock a como estaba en la foto (solo toca lo que cambió).
export async function restoreStock(snapshot: Map<string, number>) {
  const now = await stockSnapshot();
  for (const [id, stock] of snapshot) if (now.get(id) !== stock) await sql`update variant set stock = ${stock} where id = ${id}`;
}

type WebFixtures = {
  // Peticiones a otros servidores que intentó hacer la página (nunca salen: ver launchOptions).
  external: string[];
  // Cada prueba arranca sin límites de intentos acumulados (desde el navegador todo sale de la misma IP)
  // y con el stock inicial en todas las variantes (no depende de lo que hayan comprado otras pruebas);
  // al terminar, deja el stock exactamente como lo encontró, aunque haya comprado, y sin intentos acumulados.
  cleanState: void;
};

export const test = base.extend<WebFixtures>({
  // El navegador solo sabe resolver "localhost": cualquier otro dominio (el real de la tienda, WhatsApp,
  // Mercado Pago…) falla al instante sin que salga nada a internet. Se hace aquí y no con page.route()
  // porque interceptar peticiones hace que Playwright conteste por su cuenta los preflight de CORS,
  // y así el checkout no probaría el CORS real del backend.
  launchOptions: async ({ launchOptions }, use) => {
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
  },
  cleanState: [
    async ({}, use) => {
      await db.clearRateLimits();
      const found = await stockSnapshot();
      await restoreStock(new Map([...found.keys()].map((id) => [id, INITIAL_STOCK])));
      await use();
      await restoreStock(found);
      await db.clearRateLimits();
    },
    { auto: true },
  ],
  external: [
    async ({ context }, use) => {
      const attempted: string[] = [];
      context.on('request', (req) => {
        if (!isLocalUrl(req.url())) attempted.push(req.url());
      });
      await use(attempted);
    },
    { auto: true },
  ],
});

// ── Dinero ─────────────────────────────────────────────────────────────────

const thousands = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
// "$ 10.000" tal como lo pinta la web (con o sin espacio tras el signo, según el navegador).
// No confunde $ 10.000 con $ 10.000.000 ni con $ 10.0001, y admite un punto final de frase.
export const cop = (n: number) => new RegExp(`\\$\\s?${thousands(n).replace(/\./g, '\\.')}(?!\\d|\\.\\d)`);
// Lee un precio pintado en pantalla ("$ 52.000" → 52000).
export const parseCop = (text: string | null) => Number((text ?? '').replace(/[^\d]/g, ''));

// ── Vigilancia de una página ───────────────────────────────────────────────

export type PageWatch = { consoleErrors: string[]; pageErrors: string[]; failedRequests: string[]; badResponses: string[]; problems: () => string[] };

// Anota errores de consola, excepciones, peticiones locales que fallan y respuestas 4xx/5xx.
export function watchPage(page: Page): PageWatch {
  const w: PageWatch = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    badResponses: [],
    problems: () => [
      ...w.consoleErrors.map((e) => `consola: ${e}`),
      ...w.pageErrors.map((e) => `excepción: ${e}`),
      ...w.failedRequests.map((e) => `petición fallida: ${e}`),
      ...w.badResponses.map((e) => `respuesta: ${e}`),
    ],
  };
  page.on('console', (msg) => {
    if (msg.type() === 'error') w.consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => w.pageErrors.push(err.message));
  page.on('requestfailed', (req: Request) => {
    const reason = req.failure()?.errorText ?? '?';
    // ERR_ABORTED es el navegador cancelando lo que estaba a medias al cambiar de página: no es un fallo.
    if (isLocalUrl(req.url()) && reason !== 'net::ERR_ABORTED') w.failedRequests.push(`${req.method()} ${req.url()} (${reason})`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) w.badResponses.push(`${res.status()} ${res.url()}`);
  });
  return w;
}

// Fuerza la carga de las imágenes diferidas y devuelve las que no cargaron.
export async function brokenImages(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const imgs = [...document.images];
    for (const img of imgs) img.loading = 'eager';
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? null
          : new Promise<void>((resolve) => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
            }),
      ),
    );
    return imgs.filter((img) => img.naturalWidth === 0).map((img) => img.currentSrc || img.src || '(sin src)');
  });
}

// ── Datos estructurados ────────────────────────────────────────────────────

export type LdNode = Record<string, any>;

// Nodos de datos estructurados (JSON-LD) de un HTML. Cada página publica un solo bloque con su "@graph".
export function ldNodesOf(html: string): LdNode[] {
  return html
    .split('<script type="application/ld+json">')
    .slice(1)
    .flatMap((part) => {
      const block = JSON.parse(part.slice(0, part.indexOf('</script>'))) as LdNode;
      return Array.isArray(block['@graph']) ? (block['@graph'] as LdNode[]) : [block];
    });
}
export const ldNodes = async (page: Page): Promise<LdNode[]> => ldNodesOf(await page.content());
// El nodo de un tipo ("Product", "FAQPage"…), o undefined si la página no lo publica.
export const ldNode = (nodes: LdNode[], type: string) => nodes.find((n) => n['@type'] === type);

// Revisión básica de accesibilidad de lo que se ve: enlaces y botones con nombre, campos con etiqueta,
// ids sin repetir y encabezados que no se saltan niveles. Devuelve la lista de problemas.
export async function basicA11yProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const name = (el: Element) =>
      (el.getAttribute('aria-label') ?? '').trim() ||
      (el.textContent ?? '').trim() ||
      [...el.querySelectorAll('img')].map((i) => i.alt).join('').trim() ||
      (el.getAttribute('title') ?? '').trim();
    const out: string[] = [];
    for (const a of document.querySelectorAll('a')) if (visible(a) && !name(a)) out.push(`enlace sin nombre: ${a.outerHTML.slice(0, 140)}`);
    for (const b of document.querySelectorAll('button')) if (visible(b) && !name(b)) out.push(`botón sin nombre: ${b.outerHTML.slice(0, 140)}`);
    for (const field of document.querySelectorAll<HTMLInputElement>('input, select, textarea')) {
      const labelled = (field.labels?.length ?? 0) > 0 || field.hasAttribute('aria-label') || field.hasAttribute('aria-labelledby');
      if (field.type !== 'hidden' && !labelled) out.push(`campo sin etiqueta: ${field.outerHTML.slice(0, 140)}`);
    }
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    const repeated = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    if (repeated.length) out.push(`ids repetidos: ${repeated.join(', ')}`);
    const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(visible).map((h) => Number(h.tagName[1]));
    levels.forEach((level, i) => {
      if (i > 0 && level > levels[i - 1] + 1) out.push(`encabezados: salta de h${levels[i - 1]} a h${level}`);
    });
    return out;
  });
}

// Píxeles que el contenido se sale del ancho de la pantalla (0 = no hay scroll horizontal).
export const horizontalOverflow = (page: Page) =>
  page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth);

// ── Carrito ────────────────────────────────────────────────────────────────

// Deja un carrito armado en el navegador (hay que estar en el origen de la web para tocar su almacenamiento).
export async function seedCart(page: Page, cart: { items?: WebCart['items']; bundles?: { bundleId: string; picks: { variantId: string; qty: number }[] }[] }) {
  if (!page.url().startsWith(SITE_ORIGIN)) await page.goto('/robots.txt');
  const full: WebCart = {
    items: cart.items ?? [],
    bundles: (cart.bundles ?? []).map((b, i) => ({ key: `prueba-${Date.now()}-${i}`, ...b })),
  };
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [CART_KEY, JSON.stringify(full)] as const);
}

export async function storedCart(page: Page): Promise<WebCart> {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '{"items":[],"bundles":[]}'), CART_KEY);
}

// El contador del carrito en la barra de navegación.
export const cartBadge = (page: Page) => page.locator('[data-cart-count]');
export const cartLink = (page: Page) => page.locator('[data-cart-link]');

// Espera a que el contador muestre `n` (con 0 se oculta).
export async function expectCartCount(page: Page, n: number) {
  if (n === 0) {
    await expect(cartBadge(page)).toBeHidden();
    await expect(cartLink(page)).toHaveAttribute('aria-label', 'Carrito');
  } else {
    await expect(cartBadge(page)).toBeVisible();
    await expect(cartBadge(page)).toHaveText(String(n));
    await expect(cartLink(page)).toHaveAttribute('aria-label', `Carrito, ${n} ${n === 1 ? 'producto' : 'productos'}`);
  }
}

// Página del carrito: sus partes.
export const cartPage = (page: Page) => {
  const root = page.locator('section.cart');
  const form = root.locator('form.checkout');
  return {
    root,
    empty: root.locator('.cart-empty'),
    grid: root.locator('.cart-grid'),
    lines: root.locator('.cart-lines > li'),
    line: (name: string | RegExp) => root.locator('.cart-lines > li').filter({ has: page.locator('.name', { hasText: name }) }),
    subtotal: root.locator('[data-subtotal]'),
    feeRow: root.locator('[data-fee-row]'),
    fee: root.locator('[data-fee]'),
    total: root.locator('[data-total]'),
    stockNote: root.locator('.cart-stock'),
    form,
    name: form.getByLabel('Nombre'),
    email: form.getByLabel('Correo'),
    phone: form.getByLabel('Celular (WhatsApp)'),
    delivery: form.locator('fieldset.delivery'),
    city: form.getByLabel('Municipio (Quindío)'),
    address: form.getByLabel('Dirección'),
    notes: form.getByLabel('Indicaciones (opcional)'),
    digitalNote: form.locator('.digital-note'),
    consent: form.getByRole('checkbox', { name: /Autorizo a Blend/ }),
    error: form.locator('.error'),
    submit: form.locator('button[type=submit]'),
  };
};

export type Buyer = { name: string; email: string; phone: string };

// Llena el formulario del carrito. `city: null` deja la entrega sin tocar (pedidos solo de e-books).
export async function fillCheckout(page: Page, who: Buyer, opts: { city?: string | null; address?: string; notes?: string; consent?: boolean } = {}) {
  const c = cartPage(page);
  await c.name.fill(who.name);
  await c.email.fill(who.email);
  await c.phone.fill(who.phone);
  if (opts.city !== null) {
    await c.city.selectOption(opts.city ?? 'Armenia');
    await c.address.fill(opts.address ?? 'Calle 10 # 14-25, apto 301');
    if (opts.notes !== undefined) await c.notes.fill(opts.notes);
  }
  if (opts.consent ?? true) await c.consent.check();
}

// ── Pago en el simulador ───────────────────────────────────────────────────

const SIMULATOR_URL = new RegExp(`^${MOCKS_ORIGIN.replace(/[.]/g, '\\.')}/mp/checkout/[\\w-]+$`);
const ORDER_URL = new RegExp(`^${SITE_ORIGIN.replace(/[.]/g, '\\.')}/pedido\\?id=[0-9a-f-]{36}&t=`);

// Pulsa "Ir a pagar" y espera la página de pago simulada. Devuelve el id de la orden en Mercado Pago.
export async function goToPayment(page: Page): Promise<string> {
  await cartPage(page).submit.click();
  await page.waitForURL(SIMULATOR_URL);
  await expect(page.getByRole('heading', { name: 'Mercado Pago · simulador' })).toBeVisible();
  return page.url().split('/').pop()!;
}

// En el simulador: paga, rechaza o deja pendiente, y espera el regreso a /pedido.
export async function decidePayment(page: Page, outcome: 'approved' | 'rejected' | 'pending'): Promise<{ id: string; token: string }> {
  await page.locator(`button[data-outcome="${outcome}"]`).click();
  await page.waitForURL(ORDER_URL);
  const url = new URL(page.url());
  return { id: url.searchParams.get('id')!, token: url.searchParams.get('t')! };
}

// Página /pedido: sus partes.
export const orderPage = (page: Page) => {
  const root = page.locator('section.order');
  return {
    root,
    number: root.locator('[data-number]'),
    title: root.locator('[data-title]'),
    text: root.locator('[data-text]'),
    lines: root.locator('.order-lines > li'),
    list: root.locator('.order-lines'),
    totalBox: root.locator('.order-total'),
    total: root.locator('[data-total]'),
    primary: root.locator('[data-primary]'),
    help: root.locator('[data-help]'),
  };
};

// ── Página de producto ─────────────────────────────────────────────────────

export const productPage = (page: Page) => {
  const box = page.locator('[data-order]');
  return {
    box,
    // La opción se elige pulsando su etiqueta (el radio real está oculto a la vista).
    format: (label: RegExp | string) => box.locator('label.format').filter({ has: page.locator('.format-name', { hasText: label }) }),
    radio: (value: 'lata' | 'six' | 'litro') => box.locator(`input[name="formato"][value="${value}"]`),
    price: box.locator('[data-total]'),
    qty: box.locator('[data-qty]'),
    plus: box.getByRole('button', { name: 'Agregar una' }),
    minus: box.getByRole('button', { name: 'Quitar una' }),
    add: box.locator('[data-add]'),
    added: box.locator('[data-added]'),
    low: box.locator('[data-low]'),
    buybar: page.locator('[data-buybar]'),
    buybarCta: page.locator('[data-buybar-cta]'),
  };
};

// Fila de un sabor en el armador de combos.
export const comboBuilder = (page: Page, slug = 'six-pack-flow') => {
  const section = page.locator(`section.pack#${slug}`);
  return {
    section,
    pick: (flavor: string) => section.locator('li.pack-pick').filter({ has: page.locator('.pack-pick-name', { hasText: flavor }) }),
    plus: (flavor: string) => section.getByRole('button', { name: `Agregar una ${flavor}`, exact: true }),
    minus: (flavor: string) => section.getByRole('button', { name: `Quitar una ${flavor}`, exact: true }),
    count: (flavor: string) => section.getByRole('group', { name: `Latas de ${flavor}`, exact: true }).locator('output'),
    left: section.locator('[data-left]'),
    total: section.locator('[data-pack-total]'),
    add: section.locator('[data-pack-add]'),
    added: section.locator('[data-pack-added]'),
  };
};

// Pulsa `times` veces un botón de sumar o restar.
export async function press(button: Locator, times: number) {
  for (let i = 0; i < times; i++) await button.click();
}
