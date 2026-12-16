// Productos y combos en el panel: lista, edición, publicar/despublicar, variantes, fotos, PDF de e-books
// y combos. Todo lo que se cambia se comprueba también desde afuera: catálogo público y cobro.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { API_ORIGIN, OWNER_STATE, STORAGE_DIR, TESTS_DIR } from '../setup/env';
import {
  actionError, auditMark, auditSince, callAction, catalogSnapshot, ensureOwnerState, formatCOP, ownerApi, ownerRow, pageAs, panelApi, panelUpload, restoreCatalog, restoreStock,
  stockSnapshot, type CatalogSnapshot, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { linksIn, waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { customer, lata, litro, paidOrder, postCheckout, randomIp, seed, sixPack, startOrder } from '../helpers/shop';

const fixture = (name: string) => resolve(TESTS_DIR, 'fixtures', name);

let stock: StockSnapshot;
let snapshot: CatalogSnapshot;
test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  snapshot = await catalogSnapshot();
});
test.beforeEach(async ({ page }) => {
  await db.clearRateLimits();
  // El editor avisa antes de salir con cambios sin guardar y pide confirmar al quitar fotos: se acepta.
  page.on('dialog', (d) => void d.accept().catch(() => {}));
});
// Cada prueba deja productos, variantes, fotos, combos y stock como los encontró.
test.afterEach(async () => {
  await restoreStock(stock);
  await restoreCatalog(snapshot);
});

type PublicCatalog = {
  products: { id: string; slug: string; name: string; headline: string; variants: { id: string; name: string; price: number }[]; card?: any; cutout?: any; gallery?: any[] }[];
  bundles: { id: string; slug: string; name: string; size: number; price: number; pricing: string; variantIds: string[]; featured: boolean; image: any; prices: Record<string, number> }[];
};
const catalog = async (request: APIRequestContext) => (await (await request.get(`${API_ORIGIN}/api/catalog`)).json()) as PublicCatalog;
const publicStock = async (request: APIRequestContext) => ((await (await request.get(`${API_ORIGIN}/api/stock`)).json()) as { stock: Record<string, unknown> }).stock;
const productBySlug = async (slug: string) => (await sql<any[]>`select * from product where slug = ${slug}`)[0];
const productById = async (id: string) => (await sql<any[]>`select * from product where id = ${id}`)[0];
const variantsOf = (productId: string) => sql<any[]>`select * from variant where product_id = ${productId} order by sort_order, name`;
const imagesOf = (productId: string) => sql<any[]>`select * from product_image where product_id = ${productId} order by sort_order`;
const bundleById = async (id: string) => (await sql<any[]>`select * from bundle where id = ${id}`)[0];
const stored = (key: string) => existsSync(resolve(STORAGE_DIR, key));
// Todo lo que hay guardado como foto pública (para comprobar que un intento fallido no dejó nada).
const mediaFiles = () => (existsSync(resolve(STORAGE_DIR, 'media')) ? readdirSync(resolve(STORAGE_DIR, 'media')).sort() : []);
const SESSION_CLOSED = 'Tu sesión se cerró. Entra de nuevo y vuelve a guardar.';
const markPublished = () => sql`insert into setting (key, value) values ('published_at', ${sql.json(new Date().toISOString())}) on conflict (key) do update set value = excluded.value`;
const checkoutError = async (request: APIRequestContext, body: Parameters<typeof postCheckout>[1]) => {
  const res = await postCheckout(request, { consent: true, customer: customer('catalogo'), delivery: { city: 'Armenia', address: 'Calle 10 # 14-25' }, ...(body as object) });
  return { status: res.status(), error: ((await res.json()) as { error?: string }).error };
};

// ── El editor ──
const field = (page: Page, label: string) => page.locator('#editor').getByLabel(label, { exact: true });
// La etiqueta de "Estado" envuelve el <select>: su texto incluye las opciones, por eso se busca por el comienzo.
const statusSelect = (page: Page) => page.locator('#editor').getByLabel(/^Estado/);
const variantRows = (page: Page) => page.locator('#variants tr');
const inRow = (row: ReturnType<typeof variantRows>, label: string) => row.getByLabel(label, { exact: true });
const imageCards = (page: Page) => page.locator('#images .img');

async function openProduct(page: Page, id: string) {
  await page.goto(`/admin/productos/${id}`);
  await expect(page.locator('#editor')).toBeVisible();
}
async function openBundle(page: Page, id: string) {
  await page.goto(`/admin/productos/combos/${id}`);
  await expect(page.locator('#bundle')).toBeVisible();
}

// Guarda y espera el aviso de éxito. El editor recarga la página 0,6 s después de guardar: la recarga se
// retiene hasta ver el aviso y luego se deja pasar, para no depender de ese intervalo.
async function saveOk(page: Page, message = 'Guardado.') {
  const url = page.url();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const isThisPage = (u: URL) => u.href === url;
  const hold = async (route: Route) => {
    await gate;
    await route.continue();
  };
  await page.route(isThisPage, hold);
  const reloaded = page.waitForEvent('load');
  reloaded.catch(() => {});
  try {
    await page.getByRole('button', { name: /^Guardar/ }).click();
    await expect(page.locator('#ok')).toHaveText(message);
  } finally {
    release();
  }
  await reloaded;
  await page.unroute(isThisPage, hold);
}
async function saveFails(page: Page, message: string | RegExp) {
  await page.getByRole('button', { name: /^Guardar/ }).click();
  await expect(page.locator('#error')).toContainText(message);
  await expect(page.locator('#ok')).toBeHidden();
}

// Producto nuevo en borrador, creado con la acción real del panel.
async function createDraft(type: 'drink' | 'ebook', name: string): Promise<string> {
  const api = await ownerApi();
  const res = await callAction(api, 'catalog.createProduct', { type, name });
  expect(await actionError(res), `crear ${name}`).toBeNull();
  await api.dispose();
  const [row] = await sql<{ id: string }[]>`select id from product where name = ${name} order by created_at desc limit 1`;
  return row.id;
}

test.describe('lista de productos', () => {
  test('muestra bebidas, e-books y combos con su precio, stock y estado', async ({ page }) => {
    const americano = lata('americano-ice');
    await db.setStock(americano.id, 0);
    await page.goto('/admin/productos');
    const section = (title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

    for (const slug of ['detox', 'pink-cloud', 'sunset', 'latte-ice', 'americano-ice']) {
      const p = await productBySlug(slug);
      const variants = (await variantsOf(p.id)).filter((v) => v.active);
      const prices = variants.map((v) => v.price as number);
      const [min, max] = [Math.min(...prices), Math.max(...prices)];
      const row = section('Bebidas').getByRole('link', { name: new RegExp(`^\\s*${p.name}`) });
      await expect(row, slug).toHaveAttribute('href', `/admin/productos/${p.id}`);
      await expect(row).toContainText(min === max ? formatCOP(min) : `${formatCOP(min)} – ${formatCOP(max)}`);
      await expect(row).toContainText(`${variants.reduce((s, v) => s + v.stock, 0)} en stock`);
      await expect(row).toContainText('Publicado');
    }
    // Sin unidades se marca en rojo.
    await expect(section('Bebidas').getByRole('link', { name: /Americano Ice/ }).locator('.badge-bad')).toHaveText('0 en stock');

    const ebooks = section('E-books');
    await expect(ebooks.getByRole('link', { name: new RegExp(seed().ebook.name) })).toContainText(/PDF listo.*Publicado/s);
    await expect(ebooks.getByRole('link', { name: new RegExp(seed().ebook.name) })).toContainText(formatCOP(seed().ebook.price));
    await expect(ebooks.getByRole('link', { name: /Título del e-book dos/ })).toContainText(/Sin PDF.*Borrador/s);

    const combo = section('Combos').getByRole('link', { name: /Six pack Flow/ });
    await expect(combo).toContainText('6 unidades · precio por caja');
    await expect(combo).toContainText(formatCOP(sixPack().price));
    await expect(combo).toContainText('Activo');

    await section('Bebidas').getByRole('link', { name: /Detox/ }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Detox');
    await expect(page.getByText('Bebida · /bebidas/detox')).toBeVisible();
  });

  test('crear una bebida o un e-book: nacen en borrador, con una variante, y no salen en la web', async ({ page, request }) => {
    const mark = await auditMark();
    await page.goto('/admin/productos');
    await page.getByLabel('Tipo').selectOption('drink');
    await page.getByLabel('Nombre', { exact: true }).fill('Té Frío de Maracuyá');
    await page.getByRole('button', { name: 'Crear', exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/productos\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Té Frío de Maracuyá');
    await expect(statusSelect(page)).toHaveValue('draft');
    await expect(field(page, 'Dirección en la web')).toHaveValue('te-frio-de-maracuya');

    const drink = await productBySlug('te-frio-de-maracuya');
    expect(page.url()).toContain(drink.id);
    expect(drink).toMatchObject({ type: 'drink', status: 'draft', line: 'flow', volume: '330 ml' });
    expect(await variantsOf(drink.id)).toMatchObject([{ name: 'Lata 330 ml', price: 10000, track_stock: true, stock: 0, active: true }]);
    expect((await catalog(request)).products.map((p) => p.slug)).not.toContain('te-frio-de-maracuya');
    expect(await auditSince(mark, 'product.create')).toMatchObject([{ entity_id: drink.id, user_id: (await ownerRow()).id, after: { type: 'drink', name: 'Té Frío de Maracuyá' } }]);

    // Otro con el mismo nombre no pisa la dirección del primero.
    const twin = await productById(await createDraft('drink', 'Té Frío de Maracuyá'));
    expect(twin.slug).toBe('te-frio-de-maracuya-2');

    await page.goto('/admin/productos');
    await page.getByLabel('Tipo').selectOption('ebook');
    await page.getByLabel('Nombre', { exact: true }).fill('Recetario de prueba');
    await page.getByRole('button', { name: 'Crear', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Recetario de prueba');
    await expect(page.getByText('Todavía no hay PDF.')).toBeVisible();
    const ebook = await productBySlug('recetario-de-prueba');
    expect(ebook).toMatchObject({ type: 'ebook', status: 'draft', format: 'PDF', file_key: null });
    expect(await variantsOf(ebook.id)).toMatchObject([{ name: 'PDF', price: 30000, track_stock: false }]);

    // Sin nombre no se crea nada.
    const api = await ownerApi();
    const count = async () => (await sql<{ n: number }[]>`select count(*)::int as n from product`)[0].n;
    const before = await count();
    expect((await callAction(api, 'catalog.createProduct', { type: 'drink', name: '   ' })).status()).toBe(400);
    expect((await callAction(api, 'catalog.createProduct', { type: 'licor', name: 'Ron' })).status()).toBe(400);
    expect(await count()).toBe(before);
    await api.dispose();
  });
});

test.describe('editar un producto', () => {
  test('cambiar nombre, frase y precio queda guardado, en el catálogo público, en el cobro y en el registro', async ({ page, request }) => {
    const v = lata('americano-ice');
    const p = await productBySlug('americano-ice');
    const mark = await auditMark();
    await openProduct(page, p.id);
    await field(page, 'Nombre').fill('Americano Helado');
    await field(page, 'Frase corta').fill('Intenso, frío y sin azúcar.');
    await inRow(variantRows(page).first(), 'Precio').fill('11500');
    await saveOk(page);

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Americano Helado');
    await expect(inRow(variantRows(page).first(), 'Precio')).toHaveValue('11500');
    const item = (await catalog(request)).products.find((x) => x.slug === 'americano-ice')!;
    expect(item).toMatchObject({ name: 'Americano Helado', headline: 'Intenso, frío y sin azúcar.', variants: [{ id: v.id, price: 11500 }] });

    await page.goto('/admin/productos');
    await expect(page.getByRole('link', { name: /Americano Helado/ })).toContainText(formatCOP(11500));

    // Quien compra ahora paga el precio nuevo.
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    expect((await db.order(order.id)).subtotal).toBe(23000);

    const [log] = await auditSince(mark, 'product.update');
    expect(log).toMatchObject({ entity: 'product', entity_id: p.id, user_id: (await ownerRow()).id, before: { name: 'Americano Ice' } });
    expect(log.after).toMatchObject({ name: 'Americano Helado', prices: ['Lata 330 ml: 11500'] });
  });

  test('despublicar un producto lo saca del catálogo, del combo y de la compra; al publicarlo de nuevo vuelve', async ({ page, request }) => {
    const v = lata('sunset');
    const p = await productBySlug('sunset');
    const mark = await auditMark();
    expect((await catalog(request)).products.map((x) => x.slug)).toContain('sunset');

    await openProduct(page, p.id);
    await statusSelect(page).selectOption('draft');
    await saveOk(page);
    await expect(statusSelect(page)).toHaveValue('draft');

    const hidden = await catalog(request);
    expect(hidden.products.map((x) => x.slug)).not.toContain('sunset');
    expect(hidden.bundles.find((b) => b.id === sixPack().id)!.variantIds).not.toContain(v.id);
    expect(Object.keys(await publicStock(request))).not.toContain(v.id);
    expect(await checkoutError(request, { items: [{ variantId: v.id, qty: 1 }] })).toEqual({ status: 409, error: 'Uno de los productos ya no está disponible. Revisa tu carrito.' });
    expect(await checkoutError(request, { bundles: [{ bundleId: sixPack().id, picks: [{ variantId: v.id, qty: 6 }] }] })).toMatchObject({ status: 409 });
    await page.goto('/admin/productos');
    await expect(page.getByRole('link', { name: /Sunset/ })).toContainText('Borrador');

    await openProduct(page, p.id);
    await statusSelect(page).selectOption('active');
    await saveOk(page);
    const back = await catalog(request);
    expect(back.products.map((x) => x.slug)).toContain('sunset');
    expect(back.bundles.find((b) => b.id === sixPack().id)!.variantIds).toContain(v.id);
    expect((await postCheckout(request, { consent: true, customer: customer('vuelve'), delivery: { city: 'Armenia', address: 'Calle 1 # 2-3' }, items: [{ variantId: v.id, qty: 1 }] })).status()).toBe(201);

    const logs = await auditSince(mark, 'product.update');
    expect(logs.map((l) => [l.before.status, l.after.status])).toEqual([['active', 'draft'], ['draft', 'active']]);
  });

  test('no guarda datos inválidos: nombre vacío, precio en cero o con decimales, dirección repetida o mal escrita, stock negativo', async ({ page }) => {
    const p = await productBySlug('americano-ice');
    const rowsBefore = JSON.stringify([await productById(p.id), await variantsOf(p.id)]);
    const mark = await auditMark();
    await openProduct(page, p.id);
    const price = inRow(variantRows(page).first(), 'Precio');
    const stockInput = inRow(variantRows(page).first(), 'Stock');

    await field(page, 'Nombre').fill('   ');
    await saveFails(page, 'Escribe el nombre');
    await field(page, 'Nombre').fill(p.name);

    await price.fill('0');
    await saveFails(page, 'El precio debe ser mayor a 0');
    await price.fill('');
    await saveFails(page, 'El precio debe ser mayor a 0');
    await price.fill('10000.5');
    await saveFails(page, 'El precio va en pesos, sin decimales');
    await price.fill('10000');

    await field(page, 'Dirección en la web').fill('detox');
    await saveFails(page, 'La dirección en la web “detox” ya la usa Detox. Escribe una distinta.');
    await field(page, 'Dirección en la web').fill('Café Frío');
    await saveFails(page, 'La dirección en la web solo lleva minúsculas, números y guiones, sin espacios ni tildes (ej. pink-cloud)');
    await field(page, 'Dirección en la web').fill('a');
    await saveFails(page, 'La dirección en la web debe tener al menos 2 letras');
    await field(page, 'Dirección en la web').fill(p.slug);

    await stockInput.fill('-1');
    await saveFails(page, 'El stock no puede ser negativo');

    expect(JSON.stringify([await productById(p.id), await variantsOf(p.id)])).toBe(rowsBefore);
    expect(await auditSince(mark, 'product.update')).toHaveLength(0);
  });

  test('no deja publicar una bebida sin foto de tarjeta, un e-book sin PDF ni un producto sin variantes activas', async ({ page, request }) => {
    const drinkId = await createDraft('drink', 'Bebida sin fotos');
    await openProduct(page, drinkId);
    await statusSelect(page).selectOption('active');
    await saveFails(page, 'Para publicar la bebida necesita una foto marcada como “Tarjeta” (es la que sale en el catálogo).');

    const ebook = await productBySlug('borrador-02');
    expect(ebook.file_key).toBeNull();
    await openProduct(page, ebook.id);
    await statusSelect(page).selectOption('active');
    await saveFails(page, 'Sube el PDF del e-book antes de publicarlo.');

    const americano = await productBySlug('americano-ice');
    await openProduct(page, americano.id);
    await inRow(variantRows(page).first(), 'Activa').uncheck();
    await saveFails(page, 'Para publicarlo necesita al menos una variante activa.');
    await variantRows(page).first().getByRole('button', { name: 'Quitar variante' }).click();
    await expect(variantRows(page)).toHaveCount(0);
    await saveFails(page, 'El producto necesita al menos una variante con precio');

    expect((await productById(drinkId)).status).toBe('draft');
    expect((await productById(ebook.id)).status).toBe('draft');
    expect(await variantsOf(americano.id)).toMatchObject([{ active: true }]);
    const slugs = (await catalog(request)).products.map((x) => x.slug);
    expect(slugs).toContain('americano-ice');
    expect(slugs).not.toContain('borrador-02');
    expect(slugs).not.toContain('bebida-sin-fotos');
  });
});

test.describe('variantes', () => {
  test('agregar una variante con stock inicial, cambiarle precio y stock, desactivarla y quitarla', async ({ page, request }) => {
    const p = await productBySlug('americano-ice');
    await openProduct(page, p.id);
    await page.getByRole('button', { name: 'Agregar variante' }).click();
    const added = variantRows(page).last();
    await inRow(added, 'Nombre de la variante').fill('Botella de prueba');
    await inRow(added, 'Código interno (opcional)').fill('americano-botella');
    await inRow(added, 'Precio').fill('24000');
    await inRow(added, 'Stock').fill('7');
    await inRow(added, 'Alerta de stock bajo').fill('2');
    await saveOk(page);

    await expect(variantRows(page)).toHaveCount(2);
    const row = variantRows(page).nth(1);
    await expect(inRow(row, 'Nombre de la variante')).toHaveValue('Botella de prueba');
    await expect(inRow(row, 'Stock')).toHaveValue('7');
    const created = (await variantsOf(p.id)).find((v) => v.name === 'Botella de prueba');
    expect(created).toMatchObject({ sku: 'americano-botella', price: 24000, stock: 7, low_stock: 2, track_stock: true, active: true });
    expect(await db.movements(created.id)).toEqual([{ delta: 7, stock_after: 7, reason: 'restock', note: 'Stock inicial' }]);
    const inCatalog = async () => (await catalog(request)).products.find((x) => x.slug === 'americano-ice')!.variants;
    expect(await inCatalog()).toContainEqual(expect.objectContaining({ id: created.id, name: 'Botella de prueba', price: 24000 }));
    // Ya se puede comprar.
    const order = await startOrder(request, { items: [{ variantId: created.id, qty: 2 }] });
    expect((await db.order(order.id)).subtotal).toBe(48000);
    expect(await db.stock(created.id)).toBe(5);

    // Precio y stock: el stock editado aquí queda como ajuste de inventario.
    await page.reload();
    await inRow(variantRows(page).nth(1), 'Precio').fill('26000');
    await inRow(variantRows(page).nth(1), 'Stock').fill('9');
    await saveOk(page);
    expect(await variantsOf(p.id)).toContainEqual(expect.objectContaining({ id: created.id, price: 26000, stock: 9 }));
    expect((await db.movements(created.id)).at(-1)).toEqual({ delta: 4, stock_after: 9, reason: 'adjust', note: 'Editado desde el producto' });

    // Desactivada: deja de salir en la web y de venderse, pero sigue en el panel.
    await inRow(variantRows(page).nth(1), 'Activa').uncheck();
    await saveOk(page);
    expect((await inCatalog()).map((v) => v.id)).not.toContain(created.id);
    expect(await checkoutError(request, { items: [{ variantId: created.id, qty: 1 }] })).toMatchObject({ status: 409 });
    await expect(variantRows(page)).toHaveCount(2);
  });

  test('una variante sin pedidos se puede quitar; una que ya se vendió no, solo desactivar', async ({ page, request }) => {
    const p = await productBySlug('americano-ice');
    const sold = lata('americano-ice');
    await paidOrder(request, { items: [{ variantId: sold.id, qty: 1 }] });

    // Se agrega una variante y se quita: desaparece.
    await openProduct(page, p.id);
    await page.getByRole('button', { name: 'Agregar variante' }).click();
    await inRow(variantRows(page).last(), 'Nombre de la variante').fill('Variante pasajera');
    await inRow(variantRows(page).last(), 'Precio').fill('5000');
    await saveOk(page);
    expect((await variantsOf(p.id)).map((v) => v.name)).toContain('Variante pasajera');
    await variantRows(page).nth(1).getByRole('button', { name: 'Quitar variante' }).click();
    await saveOk(page);
    expect((await variantsOf(p.id)).map((v) => v.name)).toEqual(['Lata 330 ml']);

    // La que tiene pedidos no se deja borrar (y lo demás del intento tampoco se guarda).
    await page.getByRole('button', { name: 'Agregar variante' }).click();
    await inRow(variantRows(page).last(), 'Nombre de la variante').fill('Reemplazo');
    await inRow(variantRows(page).last(), 'Precio').fill('9000');
    await variantRows(page).first().getByRole('button', { name: 'Quitar variante' }).click();
    await saveFails(page, 'Una variante que quitaste ya tiene pedidos. Desactívala en lugar de borrarla.');
    expect(await variantsOf(p.id)).toMatchObject([{ id: sold.id, name: 'Lata 330 ml', active: true }]);
    const [item] = await sql<{ variant_id: string | null }[]>`select variant_id from order_item where variant_id = ${sold.id} limit 1`;
    expect(item.variant_id).toBe(sold.id);
  });

  test('el stock editado desde el producto se suma a lo que haya: no pisa una venta que entra mientras se edita', async ({ page, request }) => {
    const v = lata('americano-ice');
    const p = await productBySlug('americano-ice');
    const before = await db.stock(v.id);
    await openProduct(page, p.id);
    const stockInput = inRow(variantRows(page).first(), 'Stock');
    await expect(stockInput).toHaveValue(String(before));

    // Con el formulario abierto entra un pedido de 2 unidades; quien edita suma 5 a lo que veía.
    await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    await stockInput.fill(String(before + 5));
    await saveOk(page);
    expect(await db.stock(v.id)).toBe(before + 3);
    expect((await db.movements(v.id)).at(-1)).toEqual({ delta: 5, stock_after: before + 3, reason: 'adjust', note: 'Editado desde el producto' });
    await expect(inRow(variantRows(page).first(), 'Stock')).toHaveValue(String(before + 3));

    // Si mientras tanto se vendió casi todo y quien edita intenta bajar más de lo que queda, no se guarda nada.
    await db.setStock(v.id, 2);
    await inRow(variantRows(page).first(), 'Stock').fill(String(before - 7));
    await field(page, 'Nombre').fill('No debe guardarse');
    await saveFails(page, 'Las unidades cambiaron mientras editabas (entró una venta). Recarga la página y vuelve a intentarlo.');
    expect(await db.stock(v.id)).toBe(2);
    expect((await productById(p.id)).name).toBe('Americano Ice');
  });
});

test.describe('fotos', () => {
  test('subir fotos, describirlas y publicarlas: la JPG queda en WebP, el recorte transparente en PNG, y al quitarlas se borran', async ({ page, request }) => {
    const id = await createDraft('drink', 'Bebida con fotos');
    const mark = await auditMark();
    await openProduct(page, id);
    await expect(imageCards(page)).toHaveCount(0);

    await page.locator('#upload-images').setInputFiles(fixture('foto.jpg'));
    await expect(page.locator('#upload-status')).toHaveText('Fotos subidas. Completa su descripción y guarda.');
    await expect(imageCards(page)).toHaveCount(1);
    await page.locator('#upload-images').setInputFiles(fixture('recorte.png'));
    await expect(imageCards(page)).toHaveCount(2);

    // La primera queda como tarjeta; la que tiene transparencia, sin recortar.
    const [jpg, png] = await imagesOf(id);
    expect(jpg).toMatchObject({ role: 'card', fit: 'cover', width: 320, height: 240 });
    expect(jpg.key).toMatch(/^media\/[0-9a-f-]{36}\.webp$/);
    expect(png).toMatchObject({ role: 'gallery', fit: 'contain', width: 200, height: 300 });
    expect(png.key).toMatch(/^media\/[0-9a-f-]{36}\.png$/);
    await expect(imageCards(page).nth(0).getByLabel('Uso de la foto')).toHaveValue('card');
    await expect(imageCards(page).nth(1).getByLabel('Ajuste')).toHaveValue('contain');
    // Se ven dentro del panel (misma dirección del panel) y la imagen cargó de verdad.
    await expect(imageCards(page).nth(0).locator('img')).toHaveAttribute('src', `/admin/${jpg.key}`);
    await expect.poll(() => imageCards(page).nth(0).locator('img').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(320);
    const served = await request.get(`${API_ORIGIN}/${jpg.key}`);
    expect(served.status()).toBe(200);
    expect(served.headers()['content-type']).toBe('image/webp');
    expect(await auditSince(mark, 'product.images_upload')).toMatchObject([{ entity_id: id, after: { count: 1 } }, { entity_id: id, after: { count: 1 } }]);

    await imageCards(page).nth(0).getByLabel('Texto alternativo').fill('Lata de prueba sobre fondo crema');
    await imageCards(page).nth(1).getByLabel('Uso de la foto').selectOption('cutout');
    await imageCards(page).nth(1).getByLabel('Texto alternativo').fill('Recorte de la lata');
    await statusSelect(page).selectOption('active');
    await saveOk(page);

    const item = (await catalog(request)).products.find((x) => x.slug === 'bebida-con-fotos')!;
    expect(item.card).toEqual({ src: `${API_ORIGIN}/${jpg.key}`, width: 320, height: 240, alt: 'Lata de prueba sobre fondo crema', focus: '50% 50%', fit: 'cover' });
    expect(item.cutout).toMatchObject({ src: `${API_ORIGIN}/${png.key}`, alt: 'Recorte de la lata', fit: 'contain' });

    // Quitar el recorte: se borra al guardar, también del almacenamiento.
    expect(stored(png.key)).toBe(true);
    await imageCards(page).nth(1).getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(imageCards(page)).toHaveCount(1);
    await saveOk(page);
    expect((await imagesOf(id)).map((i) => i.key)).toEqual([jpg.key]);
    expect(stored(png.key)).toBe(false);
    expect((await request.get(`${API_ORIGIN}/${png.key}`)).status()).toBe(404);
    expect((await catalog(request)).products.find((x) => x.slug === 'bebida-con-fotos')!.cutout).toBeNull();
  });

  test('rechaza lo que no es una foto, los formatos que no acepta y las fotos de más de 20 MB', async ({ page }) => {
    const id = await createDraft('drink', 'Bebida para fotos malas');
    await openProduct(page, id);

    await page.locator('#upload-images').setInputFiles(fixture('no-es-imagen.png'));
    // El aviso va en español y dice qué archivo fue (antes salía el error en inglés de la librería de imágenes).
    await expect(page.locator('#upload-status')).toHaveText('«no-es-imagen.png» no se pudo leer: el archivo está dañado o no es una foto. Usa JPG, PNG, WebP o AVIF.');
    await page.locator('#upload-images').setInputFiles(fixture('animacion.gif'));
    await expect(page.locator('#upload-status')).toHaveText('«animacion.gif» tiene un formato que no se acepta. Usa JPG, PNG, WebP o AVIF.');
    await expect(imageCards(page)).toHaveCount(0);

    const upload = (name: string, body: Buffer, type = 'image/jpeg') => panelUpload(`/admin/api/productos/${id}/imagenes`, [{ field: 'files', name, type, body }], { state: OWNER_STATE });
    expect(await upload('grande.jpg', Buffer.alloc(20 * 1024 * 1024 + 1, 1))).toEqual({ status: 413, body: { error: '«grande.jpg» pesa más de 20 MB.' } });
    expect(await upload('vacia.jpg', Buffer.alloc(0))).toEqual({ status: 400, body: { error: 'No llegó ninguna foto.' } });
    // Un PDF con nombre de foto tampoco pasa.
    expect((await upload('disfrazado.jpg', readFileSync(fixture('ebook.pdf')))).status).toBe(400);
    const missing = await panelUpload('/admin/api/productos/00000000-0000-4000-8000-000000000000/imagenes', [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }], { state: OWNER_STATE });
    expect(missing).toEqual({ status: 404, body: { error: 'El producto no existe.' } });
    // Desde otro sitio web (formulario ajeno con la sesión del navegador) no se acepta.
    const foreign = await panelUpload(`/admin/api/productos/${id}/imagenes`, [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }], { state: OWNER_STATE, origin: 'http://evil.test' });
    expect(foreign.status).toBe(403);

    expect(await imagesOf(id)).toHaveLength(0);
  });
});

test.describe('PDF del e-book', () => {
  test('subir el PDF permite publicar el e-book; quien lo compra y quien lo revisa en el panel descargan ese archivo', async ({ page, request }) => {
    const variant = seed().variants.find((v) => v.slug === 'borrador-02')!;
    const p = await productBySlug('borrador-02');
    const pdf = readFileSync(fixture('ebook.pdf'));
    const mark = await auditMark();
    await openProduct(page, p.id);
    await expect(page.locator('#file-info')).toContainText('Todavía no hay PDF.');

    await page.locator('#upload-pdf').setInputFiles(fixture('ebook.pdf'));
    await expect(page.locator('#ok')).toHaveText('PDF guardado: ebook.pdf.');
    await expect(page.locator('#file-info')).toContainText('ebook.pdf');
    const withFile = await productById(p.id);
    expect(withFile).toMatchObject({ file_name: 'ebook.pdf', file_size: pdf.length });
    expect(withFile.file_key).toMatch(/^private\/ebooks\/[0-9a-f-]{36}\.pdf$/);
    expect(await auditSince(mark, 'product.file_upload')).toMatchObject([{ entity_id: p.id, after: { fileName: 'ebook.pdf', size: pdf.length } }]);

    await page.reload();
    await statusSelect(page).selectOption('active');
    await saveOk(page);
    const published = await catalog(request);
    expect(published.products.map((x) => x.slug)).toContain('borrador-02');
    // El catálogo público nunca dice dónde está el archivo.
    expect(JSON.stringify(published)).not.toContain('private/');
    expect((await request.get(`${API_ORIGIN}/${withFile.file_key}`)).status()).toBe(404);
    expect((await request.get(`${API_ORIGIN}/media/${withFile.file_key.split('/').pop()}`)).status()).toBe(404);

    // Quien lo compra recibe el enlace y baja exactamente ese archivo.
    const who = customer('ebook-nuevo');
    const order = await paidOrder(request, { items: [{ variantId: variant.id, qty: 1 }], customer: who });
    const link = linksIn((await waitForEmail({ to: who.email, subject: order.number })).text).find((l) => l.startsWith(`${API_ORIGIN}/d/`))!;
    const download = await request.get(link, { headers: { 'x-forwarded-for': randomIp() } });
    expect(download.status()).toBe(200);
    expect(download.headers()['content-type']).toBe('application/pdf');
    expect((await download.body()).equals(pdf)).toBe(true);

    // Reemplazarlo: el panel descarga la versión nueva y la anterior se borra del almacenamiento.
    await expect(page.getByText('Reemplazar PDF')).toBeVisible();
    await page.locator('#upload-pdf').setInputFiles(fixture('ebook-v2.pdf'));
    await expect(page.locator('#ok')).toHaveText('PDF guardado: ebook-v2.pdf.');
    const replaced = await productById(p.id);
    expect(replaced.file_key).not.toBe(withFile.file_key);
    expect(stored(withFile.file_key)).toBe(false);
    expect(stored(replaced.file_key)).toBe(true);
    await page.reload();
    await expect(page.locator('#file-info')).toContainText('ebook-v2.pdf');
    const fromPanel = await page.request.get(await page.getByRole('link', { name: 'Descargar' }).getAttribute('href').then((h) => h!));
    expect(fromPanel.status()).toBe(200);
    expect(fromPanel.headers()['content-disposition']).toBe('attachment; filename="ebook-v2.pdf"');
    expect((await fromPanel.body()).equals(readFileSync(fixture('ebook-v2.pdf')))).toBe(true);
  });

  test('rechaza un archivo que no es PDF, uno de más de 150 MB o uno para una bebida, y conserva el que había', async ({ page }) => {
    const p = await productBySlug(seed().ebook.slug);
    expect(p.file_key).toBeTruthy();
    await openProduct(page, p.id);
    await page.locator('#upload-pdf').setInputFiles(fixture('no-es-pdf.pdf'));
    await expect(page.locator('#error')).toHaveText('El archivo no es un PDF válido.');

    const upload = (productId: string, name: string, body: Buffer, opts: { origin?: string } = {}) =>
      panelUpload(`/admin/api/productos/${productId}/archivo`, [{ field: 'file', name, type: 'application/pdf', body }], { state: OWNER_STATE, ...opts });
    // Una foto con nombre de PDF tampoco.
    expect(await upload(p.id, 'foto.pdf', readFileSync(fixture('foto.jpg')))).toEqual({ status: 400, body: { error: 'El archivo no es un PDF válido.' } });
    expect(await upload(p.id, 'vacio.pdf', Buffer.alloc(0))).toEqual({ status: 400, body: { error: 'No llegó el archivo.' } });
    const huge = Buffer.alloc(150 * 1024 * 1024 + 1, 32);
    huge.write('%PDF-1.4\n');
    expect(await upload(p.id, 'enorme.pdf', huge)).toEqual({ status: 413, body: { error: 'El PDF pesa más de 150 MB.' } });
    const drink = await productBySlug('detox');
    expect(await upload(drink.id, 'ebook.pdf', readFileSync(fixture('ebook.pdf')))).toEqual({ status: 404, body: { error: 'El e-book no existe.' } });
    expect((await upload(p.id, 'ebook.pdf', readFileSync(fixture('ebook.pdf')), { origin: 'http://evil.test' })).status).toBe(403);

    const after = await productById(p.id);
    expect(after).toMatchObject({ file_key: p.file_key, file_name: p.file_name, file_size: p.file_size });
    expect(stored(p.file_key)).toBe(true);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (menor): las rutas de subida buscan el producto con el id de la URL sin validar que sea un UUID.
  // Postgres rechaza la consulta y la ruta responde 500 en vez de 404.
  //   backend/src/pages/admin/api/productos/[id]/archivo.ts:12, .../imagenes.ts:16, backend/src/pages/admin/api/combos/[id]/imagen.ts:13
  test('subir un archivo a un producto o combo con id mal escrito responde 404, no un error del servidor', async () => {
    const pdf = await panelUpload('/admin/api/productos/abc/archivo', [{ field: 'file', name: 'ebook.pdf', type: 'application/pdf', body: readFileSync(fixture('ebook.pdf')) }], { state: OWNER_STATE });
    const photo = await panelUpload('/admin/api/productos/abc/imagenes', [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }], { state: OWNER_STATE });
    const combo = await panelUpload('/admin/api/combos/abc/imagen', [{ field: 'file', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }], { state: OWNER_STATE });
    expect([pdf.status, photo.status, combo.status]).toEqual([404, 404, 404]);
  });
});

test.describe('combos', () => {
  const flavor = (page: Page, product: string, variant = 'Lata 330 ml') => page.locator('li.flavor').filter({ hasText: product }).filter({ hasText: variant });

  test('cambiar el precio y los sabores del six pack: el catálogo y el cobro lo respetan', async ({ page, request }) => {
    const six = sixPack();
    const [detox, sunset] = [lata('detox'), lata('sunset')];
    const mark = await auditMark();
    await openBundle(page, six.id);
    await expect(page.getByLabel('Precio de la caja (COP)')).toHaveValue(String(six.price));
    await expect(flavor(page, 'Sunset').getByRole('checkbox')).toBeChecked();
    await expect(flavor(page, 'Latte Ice').getByRole('checkbox')).not.toBeChecked();

    await page.getByLabel('Precio de la caja (COP)').fill('45000');
    await expect(page.locator('#sum-main')).toHaveText(`${formatCOP(45000)} la caja`);
    await flavor(page, 'Sunset').getByRole('checkbox').uncheck();
    await saveOk(page, 'Combo guardado.');

    await expect(page.getByLabel('Precio de la caja (COP)')).toHaveValue('45000');
    await expect(flavor(page, 'Sunset').getByRole('checkbox')).not.toBeChecked();
    const b = (await catalog(request)).bundles.find((x) => x.id === six.id)!;
    expect(b.price).toBe(45000);
    expect(b.variantIds).toContain(detox.id);
    expect(b.variantIds).not.toContain(sunset.id);

    const order = await startOrder(request, { bundles: [{ bundleId: six.id, picks: [{ variantId: detox.id, qty: 6 }] }] });
    expect((await db.order(order.id)).subtotal).toBe(45000);
    expect(await checkoutError(request, { bundles: [{ bundleId: six.id, picks: [{ variantId: detox.id, qty: 5 }, { variantId: sunset.id, qty: 1 }] }] })).toEqual({
      status: 400,
      error: 'Ese sabor no se puede elegir en Six pack Flow.',
    });

    const [log] = await auditSince(mark, 'bundle.update');
    expect(log).toMatchObject({ entity: 'bundle', entity_id: six.id, user_id: (await ownerRow()).id, before: { price: six.price, active: true }, after: { price: 45000, active: true } });
    await page.goto('/admin/productos');
    await expect(page.getByRole('link', { name: /Six pack Flow/ })).toContainText(formatCOP(45000));
  });

  test('desactivar el combo lo saca de la web y de la compra; sin sabores o sin precio no se puede activar', async ({ page, request }) => {
    const six = sixPack();
    const detox = lata('detox');
    await openBundle(page, six.id);
    await page.getByLabel('Activo (se puede comprar)').uncheck();
    await saveOk(page, 'Combo guardado.');
    await expect(page.locator('.head .badge').first()).toHaveText('Inactivo');
    expect((await catalog(request)).bundles.map((x) => x.id)).not.toContain(six.id);
    expect(await checkoutError(request, { bundles: [{ bundleId: six.id, picks: [{ variantId: detox.id, qty: 6 }] }] })).toEqual({ status: 409, error: 'Uno de los combos ya no está disponible.' });
    await page.goto('/admin/productos');
    await expect(page.getByRole('link', { name: /Six pack Flow/ })).toContainText('Inactivo');

    await openBundle(page, six.id);
    await page.getByLabel('Activo (se puede comprar)').check();
    for (const item of await page.locator('li.flavor').getByRole('checkbox').all()) await item.uncheck();
    await saveFails(page, 'Elige al menos un sabor para poder activarlo.');
    await flavor(page, 'Detox').getByRole('checkbox').check();
    await page.getByLabel('Precio de la caja (COP)').fill('');
    await expect(page.locator('#sum-main')).toHaveText('Escribe el precio de la caja');
    await saveFails(page, 'Escribe el precio de la caja.');
    await page.getByLabel('Precio de la caja (COP)').fill('42000');
    await page.getByLabel('Unidades por caja').fill('1');
    await saveFails(page, 'Mínimo 2 unidades');
    await page.getByLabel('Dirección en la web').fill('Six Pack!');
    await page.getByLabel('Unidades por caja').fill('6');
    await saveFails(page, 'La dirección en la web solo lleva minúsculas, números y guiones, sin espacios ni tildes (ej. pink-cloud)');

    // Nada de lo rechazado se guardó: sigue inactivo, con su precio y sus tres sabores.
    expect(await bundleById(six.id)).toMatchObject({ active: false, price: six.price, size: 6, slug: 'six-pack-flow' });
    expect((await sql`select variant_id from bundle_variant where bundle_id = ${six.id}`).map((r) => r.variant_id).sort()).toEqual([...six.variantIds].sort());
  });

  test('crear un combo con precio por sabor: publica el "desde", cobra según la mezcla y solo uno queda destacado', async ({ page, request }) => {
    const [latte, americano] = [lata('latte-ice'), lata('americano-ice')];
    await sql`update bundle set featured = true where id = ${sixPack().id}`;
    const mark = await auditMark();
    await page.goto('/admin/productos');
    await page.getByLabel('Nombre del combo').fill('Caja de cafés de prueba');
    await page.getByRole('button', { name: 'Crear combo' }).click();
    await expect(page).toHaveURL(/\/admin\/productos\/combos\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Caja de cafés de prueba');
    await expect(page.locator('.head .badge').first()).toHaveText('Inactivo');
    const id = page.url().split('/').pop()!;
    expect(await bundleById(id)).toMatchObject({ slug: 'caja-de-cafes-de-prueba', active: false, size: 6, pricing: 'fixed', featured: false });
    expect((await catalog(request)).bundles.map((b) => b.id)).not.toContain(id);
    expect(await auditSince(mark, 'bundle.create')).toMatchObject([{ entity_id: id, after: { name: 'Caja de cafés de prueba' } }]);

    await page.getByRole('radio', { name: /^Precio por sabor/ }).check();
    await page.getByLabel('Unidades por caja').fill('4');
    await flavor(page, 'Latte Ice').getByRole('checkbox').check();
    await flavor(page, 'Americano Ice').getByRole('checkbox').check();
    await page.getByLabel('Precio de Latte Ice Lata 330 ml dentro del combo').fill('9000');
    // Un sabor elegido sin precio no se acepta (ni desde el formulario ni llamando la acción a mano).
    await page.getByLabel('Precio de Americano Ice Lata 330 ml dentro del combo').fill('');
    await saveFails(page, 'El precio por sabor debe ser mayor a 0');
    const api = await ownerApi();
    const draft = await bundleById(id);
    const noPrice = await callAction(
      api,
      'catalog.saveBundle',
      { id, name: draft.name, slug: draft.slug, description: '', size: 4, pricing: 'per_item', price: 0, active: true, featured: false, sortOrder: 0, variants: [{ variantId: latte.id, unitPrice: 9000 }, { variantId: americano.id, unitPrice: null }] },
      { json: true },
    );
    expect(await actionError(noPrice)).toEqual({ status: 400, code: 'BAD_REQUEST', message: 'Ponle precio en combo a cada sabor elegido.' });
    await api.dispose();
    await page.getByLabel('Precio de Americano Ice Lata 330 ml dentro del combo').fill('8000');
    await expect(page.locator('#sum-main')).toHaveText(`${formatCOP(32000)} – ${formatCOP(36000)}`);
    await page.getByLabel('Activo (se puede comprar)').check();
    await page.getByLabel('Destacar en el inicio').check();
    await saveOk(page, 'Combo guardado.');
    await expect(page.locator('.head .badge')).toHaveText(['Activo en la web', 'Destacado en el inicio']);
    // En Actividad se lee qué cambió (antes solo decía el precio).
    await page.goto('/admin/actividad');
    await expect(page.locator('tr', { hasText: 'Editó un combo' }).first()).toContainText('de 6 a 4 unidades; quedó destacado en el inicio; quedó activo.');

    const b = (await catalog(request)).bundles.find((x) => x.id === id)!;
    expect(b).toMatchObject({ pricing: 'per_item', size: 4, price: 32000, featured: true, prices: { [latte.id]: 9000, [americano.id]: 8000 } });
    expect([...b.variantIds].sort()).toEqual([latte.id, americano.id].sort());
    // Al destacar este, el que estaba destacado deja de estarlo.
    expect((await bundleById(sixPack().id)).featured).toBe(false);

    const order = await startOrder(request, { bundles: [{ bundleId: id, picks: [{ variantId: latte.id, qty: 3 }, { variantId: americano.id, qty: 1 }] }] });
    expect((await db.order(order.id)).subtotal).toBe(3 * 9000 + 8000);
    expect(await db.items(order.id)).toMatchObject([{ name: 'Caja de cafés de prueba', variant_name: '3 × Latte Ice, 1 × Americano Ice', unit_price: 35000, quantity: 1 }]);
    expect(await checkoutError(request, { bundles: [{ bundleId: id, picks: [{ variantId: latte.id, qty: 3 }] }] })).toEqual({ status: 400, error: 'Caja de cafés de prueba lleva exactamente 4 unidades.' });
    expect(await checkoutError(request, { bundles: [{ bundleId: id, picks: [{ variantId: litro('detox').id, qty: 4 }] }] })).toEqual({ status: 400, error: 'Ese sabor no se puede elegir en Caja de cafés de prueba.' });
  });

  test('foto del combo: se sube, sale en el catálogo con su descripción y se puede quitar', async ({ page, request }) => {
    const six = sixPack();
    const mark = await auditMark();
    await openBundle(page, six.id);
    await expect(page.getByText('Sin foto: la web arma la portada con los colores de los sabores.')).toBeVisible();

    // Lo que no es una foto se rechaza con un aviso y no cambia nada.
    await page.locator('#upload').setInputFiles(fixture('no-es-imagen.png'));
    await expect(page.locator('#photo-status')).toBeVisible();
    await expect(page.locator('#photo-status')).not.toHaveText('Subiendo foto…');
    expect((await bundleById(six.id)).image_key).toBeNull();

    let reloaded = page.waitForEvent('load');
    await page.locator('#upload').setInputFiles(fixture('foto.jpg'));
    await reloaded;
    await expect(page.locator('#photo-img')).toBeVisible();
    await expect(page.getByText('Cambiar foto')).toBeVisible();
    const withPhoto = await bundleById(six.id);
    expect(withPhoto).toMatchObject({ image_width: 320, image_height: 240 });
    expect(withPhoto.image_key).toMatch(/^media\/[0-9a-f-]{36}\.webp$/);
    await expect(page.locator('#photo-img')).toHaveAttribute('src', `/admin/${withPhoto.image_key}`);

    await page.getByLabel('Descripción de la foto').fill('Seis latas de Flow sobre una mesa');
    await saveOk(page, 'Combo guardado.');
    expect((await catalog(request)).bundles.find((x) => x.id === six.id)!.image).toEqual({
      src: `${API_ORIGIN}/${withPhoto.image_key}`, width: 320, height: 240, alt: 'Seis latas de Flow sobre una mesa', focus: '50% 50%', fit: 'cover',
    });
    expect((await request.get(`${API_ORIGIN}/${withPhoto.image_key}`)).status()).toBe(200);

    // Solo se quita desde el propio panel.
    const api = await ownerApi();
    const foreign = await api.delete(`/admin/api/combos/${six.id}/imagen`, { headers: { origin: 'http://evil.test' } });
    expect(foreign.status()).toBe(403);
    await api.dispose();
    expect((await bundleById(six.id)).image_key).toBe(withPhoto.image_key);

    reloaded = page.waitForEvent('load');
    await page.getByRole('button', { name: 'Quitar', exact: true }).click();
    await reloaded;
    await expect(page.getByText('Sin foto: la web arma la portada con los colores de los sabores.')).toBeVisible();
    expect((await bundleById(six.id)).image_key).toBeNull();
    expect(stored(withPhoto.image_key)).toBe(false);
    expect((await catalog(request)).bundles.find((x) => x.id === six.id)!.image).toBeNull();
    expect((await auditSince(mark)).map((l) => l.action).filter((a) => a.startsWith('bundle.image'))).toEqual(['bundle.image_upload', 'bundle.image_delete']);
  });
});

// Auditoría del 15 dic 2026 (P3, P4 y P5): subir varias fotos podía dejar "la mitad" guardada sin avisar,
// "Guardar cambios" borraba las fotos que la página no conocía, y con la sesión vencida el editor decía
// "Guardado." sin haber guardado nada.
test.describe('guardar y subir sin sorpresas', () => {
  test('si una foto del grupo no sirve no se guarda ninguna, y el aviso dice cuál fue', async ({ page }) => {
    const id = await createDraft('drink', 'Bebida con grupo de fotos');
    const mark = await auditMark();
    const before = mediaFiles();
    await openProduct(page, id);

    await page.locator('#upload-images').setInputFiles([fixture('foto.jpg'), fixture('no-es-imagen.png'), fixture('recorte.png')]);
    await expect(page.locator('#upload-status')).toHaveText(
      '«no-es-imagen.png» no se pudo leer: el archivo está dañado o no es una foto. Usa JPG, PNG, WebP o AVIF. No se subió ninguna foto: quita esa o cámbiala y súbelas de nuevo.',
    );
    await expect(imageCards(page)).toHaveCount(0);
    expect(await imagesOf(id)).toHaveLength(0);
    expect(mediaFiles()).toEqual(before);
    expect(await auditSince(mark, 'product.images_upload')).toHaveLength(0);

    // Una de más de 20 MB tampoco deja entrar a las demás.
    const mixed = await panelUpload(
      `/admin/api/productos/${id}/imagenes`,
      [
        { field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) },
        { field: 'files', name: 'grande.jpg', type: 'image/jpeg', body: Buffer.alloc(20 * 1024 * 1024 + 1, 1) },
      ],
      { state: OWNER_STATE },
    );
    expect(mixed).toEqual({ status: 413, body: { error: '«grande.jpg» pesa más de 20 MB. No se subió ninguna foto: quita esa o cámbiala y súbelas de nuevo.' } });
    expect(await imagesOf(id)).toHaveLength(0);
    expect(mediaFiles()).toEqual(before);

    // Con las que sí sirven entran todas de una: se pintan, quedan en el registro y hay cambios por publicar.
    await markPublished();
    await page.locator('#upload-images').setInputFiles([fixture('foto.jpg'), fixture('recorte.png')]);
    await expect(page.locator('#upload-status')).toHaveText('Fotos subidas. Completa su descripción y guarda.');
    await expect(imageCards(page)).toHaveCount(2);
    expect((await imagesOf(id)).map((i) => i.role)).toEqual(['card', 'gallery']);
    expect(await auditSince(mark, 'product.images_upload')).toMatchObject([{ entity_id: id, after: { count: 2 } }]);
    await saveOk(page);
    await expect(page.getByRole('button', { name: 'Publicar cambios' })).toBeVisible();
  });

  test('"Guardar cambios" no borra las fotos que la persona no quitó (las que llegaron desde otra pestaña)', async ({ page }) => {
    const id = await createDraft('drink', 'Bebida de dos pestañas');
    await openProduct(page, id);
    await expect(imageCards(page)).toHaveCount(0);

    // Con el editor abierto, la foto se sube por otro lado: esta página no sabe que existe.
    const up = await panelUpload(`/admin/api/productos/${id}/imagenes`, [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }], { state: OWNER_STATE });
    expect(up.status).toBe(200);
    const [photo] = await imagesOf(id);
    expect(stored(photo.key)).toBe(true);

    await field(page, 'Frase corta').fill('Guardar no borra fotos.');
    await saveOk(page);
    expect((await productById(id)).headline).toBe('Guardar no borra fotos.');
    expect((await imagesOf(id)).map((i) => i.key)).toEqual([photo.key]);
    expect(stored(photo.key)).toBe(true);
    // Al recargar, la foto aparece en el editor.
    await expect(imageCards(page)).toHaveCount(1);

    // Quitarla a propósito sí la borra.
    await imageCards(page).first().getByRole('button', { name: 'Quitar', exact: true }).click();
    await saveOk(page);
    expect(await imagesOf(id)).toHaveLength(0);
    expect(stored(photo.key)).toBe(false);
  });

  test('con la sesión cerrada, guardar y subir fotos avisan "Tu sesión se cerró" con el enlace para entrar; nunca dicen "Guardado"', async ({ page }) => {
    const p = await productBySlug('americano-ice');
    const mark = await auditMark();
    await openProduct(page, p.id);
    await field(page, 'Nombre').fill('No debe guardarse');
    // La sesión se acaba con la página abierta (venció, o la cerraron desde otro dispositivo).
    await page.context().clearCookies();

    await page.getByRole('button', { name: /^Guardar/ }).click();
    await expect(page.locator('#error')).toContainText(SESSION_CLOSED);
    await expect(page.locator('#error').getByRole('link', { name: 'Entrar de nuevo' })).toHaveAttribute('href', `/admin/login?next=${encodeURIComponent(`/admin/productos/${p.id}`)}`);
    await expect(page.locator('#ok')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Publicar ahora' })).toBeHidden();
    // Lo escrito sigue ahí para guardarlo después de entrar.
    await expect(field(page, 'Nombre')).toHaveValue('No debe guardarse');
    expect((await productById(p.id)).name).toBe('Americano Ice');

    await page.locator('#upload-images').setInputFiles(fixture('foto.jpg'));
    await expect(page.locator('#upload-status')).toContainText(SESSION_CLOSED);
    await expect(page.locator('#upload-status')).not.toContainText('Fotos subidas');
    await expect(imageCards(page)).toHaveCount((await imagesOf(p.id)).length);
    expect(await auditSince(mark)).toHaveLength(0);
  });

  test('con la sesión cerrada, el PDF del e-book y el combo tampoco fingen que guardaron', async ({ browser }) => {
    const ebook = await productBySlug(seed().ebook.slug);
    const pdfPage = await pageAs(browser, OWNER_STATE);
    pdfPage.on('dialog', (d) => void d.accept().catch(() => {}));
    await openProduct(pdfPage, ebook.id);
    await pdfPage.context().clearCookies();
    await pdfPage.locator('#upload-pdf').setInputFiles(fixture('ebook-v2.pdf'));
    await expect(pdfPage.locator('#error')).toContainText(SESSION_CLOSED);
    await expect(pdfPage.locator('#ok')).toBeHidden();
    expect((await productById(ebook.id)).file_key).toBe(ebook.file_key);
    await pdfPage.context().close();

    const six = sixPack();
    const comboPage = await pageAs(browser, OWNER_STATE);
    comboPage.on('dialog', (d) => void d.accept().catch(() => {}));
    await openBundle(comboPage, six.id);
    await comboPage.getByLabel('Precio de la caja (COP)').fill('1000');
    await comboPage.context().clearCookies();
    await comboPage.getByRole('button', { name: /^Guardar/ }).click();
    await expect(comboPage.locator('#error')).toContainText(SESSION_CLOSED);
    await expect(comboPage.locator('#error').getByRole('link', { name: 'Entrar de nuevo' })).toBeVisible();
    await expect(comboPage.locator('#ok')).toBeHidden();
    expect((await bundleById(six.id)).price).toBe(six.price);
    await comboPage.locator('#upload').setInputFiles(fixture('foto.jpg'));
    await expect(comboPage.locator('#photo-status')).toContainText(SESSION_CLOSED);
    expect((await bundleById(six.id)).image_key).toBeNull();
    await comboPage.context().close();
  });

  test('sin sesión, las acciones y las subidas responden 401 con el aviso (no una redirección que parezca éxito)', async () => {
    const p = await productBySlug('americano-ice');
    const anonymous = await panelApi();
    for (const name of ['catalog.saveProduct', 'catalog.saveBundle', 'catalog.adjustStock', 'orders.cancel']) {
      const res = await callAction(anonymous, name, { id: p.id }, { json: true });
      expect(await actionError(res), name).toEqual({ status: 401, code: 'UNAUTHORIZED', message: SESSION_CLOSED });
    }
    await anonymous.dispose();
    const photo = [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: readFileSync(fixture('foto.jpg')) }];
    expect(await panelUpload(`/admin/api/productos/${p.id}/imagenes`, photo)).toEqual({ status: 401, body: { error: SESSION_CLOSED, code: 'SESSION' } });
    expect(await panelUpload(`/admin/api/productos/${p.id}/archivo`, [{ ...photo[0], field: 'file' }])).toEqual({ status: 401, body: { error: SESSION_CLOSED, code: 'SESSION' } });
    expect(await panelUpload(`/admin/api/combos/${sixPack().id}/imagen`, [{ ...photo[0], field: 'file' }])).toEqual({ status: 401, body: { error: SESSION_CLOSED, code: 'SESSION' } });
  });

  test('guardar no publica solo: aparece "Publicar ahora" junto al aviso, y al usarlo publica y vuelve al producto', async ({ page }) => {
    const p = await productBySlug('americano-ice');
    await markPublished();
    await openProduct(page, p.id);
    await expect(page.getByRole('button', { name: 'Publicar cambios' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Publicar ahora' })).toBeHidden();
    const hooks = (await mocks.vercelHooks()).length;

    await field(page, 'Frase corta').fill('Frío, intenso y sin azúcar.');
    await saveOk(page);
    // Al volver de guardar: el aviso, el botón grande y el aviso fijo de "hay cambios sin publicar".
    await expect(page.locator('#ok')).toHaveText('Guardado.');
    await expect(page.locator('#after-save')).toContainText('La web todavía muestra la versión anterior.');
    await expect(page.getByRole('button', { name: 'Publicar ahora' })).toBeVisible();
    await expect(page.getByRole('form', { name: 'Cambios sin publicar' })).toContainText('Hay cambios sin publicar. La web todavía muestra la versión anterior.');
    expect((await mocks.vercelHooks()).length).toBe(hooks);

    await page.getByRole('button', { name: 'Publicar ahora' }).click();
    await expect(page).toHaveURL(/\/admin\/productos\/[0-9a-f-]{36}\?publicado=1$/);
    await expect(page.locator('main > .alert-ok')).toHaveText('Publicando: la web se actualiza en 1 o 2 minutos.');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(p.name);
    expect((await mocks.vercelHooks()).length).toBe(hooks + 1);
    await expect(page.getByRole('button', { name: 'Publicar cambios' })).toHaveCount(0);
  });
});
