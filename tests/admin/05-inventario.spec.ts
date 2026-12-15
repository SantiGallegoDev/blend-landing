// Inventario en el panel: lo disponible, lo apartado, entradas, mermas, conteo físico y su historial.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { API_ORIGIN, OWNER } from '../setup/env';
import {
  actionError, auditMark, auditSince, callAction, catalogSnapshot, ensureOwnerState, ownerApi, ownerRow, restoreCatalog, restoreStock, stockSnapshot,
  type CatalogSnapshot, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { customer, lata, litro, postCheckout, seed, settle, startOrder } from '../helpers/shop';

let stock: StockSnapshot;
let snapshot: CatalogSnapshot;
test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  snapshot = await catalogSnapshot();
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
test.afterEach(async () => {
  await restoreStock(stock);
  await restoreCatalog(snapshot);
});

const stockTable = (page: Page) => page.locator('section.card').first();
const row = (page: Page, product: string, variant: string) => stockTable(page).locator('tbody tr').filter({ hasText: product }).filter({ hasText: variant });
const available = (page: Page, product: string, variant: string) => row(page, product, variant).locator('td').nth(1).locator('.badge');
const reservedCell = (page: Page, product: string, variant: string) => row(page, product, variant).locator('td').nth(2);
const history = (page: Page) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: 'Últimos movimientos' }) }).locator('tbody tr');
const publicStock = async (request: APIRequestContext, variantId: string) =>
  ((await (await request.get(`${API_ORIGIN}/api/stock`)).json()) as { stock: Record<string, number | null> }).stock[variantId];
// Unidades de una variante apartadas por pedidos sin pagar (lo mismo que suma el panel).
const reservedInDb = async (variantId: string) => {
  const orders = await sql<{ stock_lines: { variantId: string; qty: number }[] }[]>`select stock_lines from "order" where stock_state = 'reserved'`;
  return orders.flatMap((o) => o.stock_lines).filter((l) => l.variantId === variantId).reduce((s, l) => s + l.qty, 0);
};

async function move(page: Page, product: string, variant: string, mode: 'restock' | 'shrink' | 'set', quantity: number, note = '') {
  const r = row(page, product, variant);
  await r.getByLabel('Tipo de movimiento').selectOption(mode);
  await r.getByLabel('Cantidad').fill(String(quantity));
  if (note) await r.getByLabel('Nota').fill(note);
  await r.getByRole('button', { name: 'Aplicar' }).click();
}

test('la tabla muestra lo disponible de cada variante y lo apartado por pagos en curso', async ({ page, request }) => {
  const v = lata('detox');
  const before = await db.stock(v.id);
  const reservedBefore = await reservedInDb(v.id);
  await page.goto('/admin/inventario');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inventario');

  // Todas las variantes con inventario están, con la cantidad de la base. Los e-books no llevan stock.
  for (const s of seed().variants.filter((x) => x.trackStock)) {
    await expect(available(page, s.product, s.name), `${s.product} ${s.name}`).toHaveText(String(await db.stock(s.id)));
  }
  await expect(stockTable(page).locator('tbody tr').filter({ hasText: seed().ebook.name })).toHaveCount(0);
  await expect(reservedCell(page, 'Detox', v.name)).toHaveText(String(reservedBefore));

  // Un pago en curso aparta unidades: bajan de "Disponible" y aparecen en "Apartado".
  const order = await startOrder(request, { items: [{ variantId: v.id, qty: 3 }] });
  await page.reload();
  await expect(available(page, 'Detox', v.name)).toHaveText(String(before - 3));
  await expect(reservedCell(page, 'Detox', v.name)).toHaveText(String(reservedBefore + 3));
  await expect(history(page).first()).toContainText('Reserva de checkout');
  await expect(history(page).first().locator('td').nth(3)).toHaveText('-3');
  await expect(history(page).first().locator('td').nth(5)).toHaveText('Pedido');

  // Al pagarse ya no están apartadas: son una venta.
  await settle(order, 'approved');
  await page.reload();
  await expect(available(page, 'Detox', v.name)).toHaveText(String(before - 3));
  await expect(reservedCell(page, 'Detox', v.name)).toHaveText(String(reservedBefore));
});

test('avisa con colores el stock bajo y el agotado, y marca borradores y variantes inactivas', async ({ page }) => {
  const [low, out, ok] = [lata('detox'), lata('sunset'), lata('latte-ice')];
  const [{ low_stock: threshold }] = await sql<{ low_stock: number }[]>`select low_stock from variant where id = ${low.id}`;
  await db.setStock(low.id, threshold);
  await db.setStock(out.id, 0);
  await sql`update product set status = 'draft' where slug = 'pink-cloud'`;
  await sql`update variant set active = false where id = ${litro('pink-cloud').id}`;
  await sql`update product set status = 'archived' where slug = 'americano-ice'`;
  await page.goto('/admin/inventario');

  await expect(available(page, 'Detox', low.name)).toHaveClass(/badge-warn/);
  await expect(available(page, 'Sunset', out.name)).toHaveClass(/badge-bad/);
  await expect(available(page, 'Sunset', out.name)).toHaveText('0');
  await expect(available(page, 'Latte Ice', ok.name)).toHaveClass(/badge-ok/);
  await expect(row(page, 'Pink Cloud', 'Lata 330 ml')).toContainText('Borrador');
  await expect(row(page, 'Pink Cloud', '1 litro')).toContainText('Inactiva');
  // Los archivados salen del inventario.
  await expect(row(page, 'Americano Ice', 'Lata 330 ml')).toHaveCount(0);
});

test('una entrada suma unidades y queda en el historial con quién la hizo, la nota y el registro', async ({ page }) => {
  const v = litro('detox');
  const before = await db.stock(v.id);
  const mark = await auditMark();
  await page.goto('/admin/inventario');
  await move(page, 'Detox', '1 litro', 'restock', 12, 'Llegó el pedido del proveedor');

  await expect(page.locator('.alert-ok')).toHaveText(`Stock actualizado: quedan ${before + 12} disponibles.`);
  await expect(available(page, 'Detox', '1 litro')).toHaveText(String(before + 12));
  const last = history(page).first().locator('td');
  await expect(last.nth(1)).toHaveText('Detox · 1 litro');
  await expect(last.nth(2)).toHaveText('Reposición');
  await expect(last.nth(3)).toHaveText('+12');
  await expect(last.nth(4)).toHaveText(String(before + 12));
  await expect(last.nth(5)).toHaveText(`${OWNER.name} · Llegó el pedido del proveedor`);

  expect(await db.stock(v.id)).toBe(before + 12);
  expect((await db.movements(v.id)).at(-1)).toEqual({ delta: 12, stock_after: before + 12, reason: 'restock', note: 'Llegó el pedido del proveedor' });
  expect(await auditSince(mark, 'stock.adjust')).toMatchObject([
    { entity: 'variant', entity_id: v.id, user_id: (await ownerRow()).id, before: { stock: before }, after: { stock: before + 12, note: 'Llegó el pedido del proveedor' } },
  ]);
});

test('una merma resta unidades, pero nunca más de las disponibles (lo apartado no se toca)', async ({ page, request }) => {
  const v = lata('pink-cloud');
  await db.setStock(v.id, 10);
  await page.goto('/admin/inventario');
  await move(page, 'Pink Cloud', v.name, 'shrink', 3, 'Latas golpeadas');
  await expect(page.locator('.alert-ok')).toHaveText('Stock actualizado: quedan 7 disponibles.');
  await expect(history(page).first()).toContainText('Merma');
  await expect(history(page).first().locator('td').nth(3)).toHaveText('-3');
  expect((await db.movements(v.id)).at(-1)).toEqual({ delta: -3, stock_after: 7, reason: 'shrink', note: 'Latas golpeadas' });

  // Un pago en curso aparta 5: quedan 2 disponibles y no se pueden dar de baja 3.
  await startOrder(request, { items: [{ variantId: v.id, qty: 5 }] });
  const movements = (await db.movements(v.id)).length;
  await page.goto('/admin/inventario');
  await expect(available(page, 'Pink Cloud', v.name)).toHaveText('2');
  await move(page, 'Pink Cloud', v.name, 'shrink', 3);
  await expect(page.locator('.alert-bad')).toHaveText('Solo hay 2 disponibles.');
  await expect(available(page, 'Pink Cloud', v.name)).toHaveText('2');
  expect(await db.stock(v.id)).toBe(2);
  expect(await db.movements(v.id)).toHaveLength(movements);
});

test('el conteo físico deja la cantidad exacta y la tienda lo ve: en cero el producto queda agotado', async ({ page, request }) => {
  const v = lata('sunset');
  const before = await db.stock(v.id);
  await page.goto('/admin/inventario');
  await move(page, 'Sunset', v.name, 'set', 4, 'Conteo de fin de mes');
  await expect(page.locator('.alert-ok')).toHaveText('Stock actualizado: quedan 4 disponibles.');
  const last = history(page).first().locator('td');
  await expect(last.nth(2)).toHaveText('Ajuste');
  await expect(last.nth(3)).toHaveText(String(4 - before));
  await expect(last.nth(4)).toHaveText('4');
  expect(await publicStock(request, v.id)).toBe(4);

  // Contar lo mismo que ya hay no crea un movimiento.
  const movements = (await db.movements(v.id)).length;
  await move(page, 'Sunset', v.name, 'set', 4);
  await expect(page.locator('.alert-ok')).toHaveText('Stock actualizado: quedan 4 disponibles.');
  expect(await db.movements(v.id)).toHaveLength(movements);

  await move(page, 'Sunset', v.name, 'set', 0);
  await expect(page.locator('.alert-ok')).toHaveText('Stock actualizado: quedan 0 disponibles.');
  await expect(available(page, 'Sunset', v.name)).toHaveClass(/badge-bad/);
  expect(await publicStock(request, v.id)).toBe(0);
  const res = await postCheckout(request, { consent: true, customer: customer('agotado'), delivery: { city: 'Armenia', address: 'Calle 1 # 2-3' }, items: [{ variantId: v.id, qty: 1 }] });
  expect(res.status()).toBe(409);
  expect(((await res.json()) as { error: string }).error).toBe('No hay suficientes unidades de Sunset (Lata 330 ml). Ajusta la cantidad.');

  // Vuelve a haber: se puede comprar otra vez.
  await move(page, 'Sunset', v.name, 'restock', 6);
  await expect(page.locator('.alert-ok')).toHaveText('Stock actualizado: quedan 6 disponibles.');
  expect(await publicStock(request, v.id)).toBe(6);
  await startOrder(request, { items: [{ variantId: v.id, qty: 6 }] });
  expect(await db.stock(v.id)).toBe(0);
});

test('cantidades inválidas, e-books y variantes que no existen se rechazan sin tocar el inventario', async () => {
  const v = lata('detox');
  const before = await db.stock(v.id);
  const movements = (await db.movements(v.id)).length;
  const mark = await auditMark();
  const api = await ownerApi();
  const adjust = async (input: Record<string, unknown>) => actionError(await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'restock', quantity: 1, ...input }));

  expect(await adjust({ quantity: -5 })).toMatchObject({ status: 400 });
  expect(await adjust({ quantity: 2.5 })).toMatchObject({ status: 400 });
  expect(await adjust({ quantity: 'muchas' })).toMatchObject({ status: 400 });
  expect(await adjust({ quantity: 1_000_001 })).toMatchObject({ status: 400 });
  expect(await adjust({ mode: 'regalar' })).toMatchObject({ status: 400 });
  expect(await adjust({ mode: 'shrink', quantity: before + 1 })).toEqual({ status: 400, code: 'BAD_REQUEST', message: `Solo hay ${before} disponibles.` });
  expect(await adjust({ variantId: seed().ebook.variantId })).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Esa variante no lleva inventario.' });
  expect(await adjust({ variantId: '00000000-0000-4000-8000-000000000000' })).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Esa variante no lleva inventario.' });
  expect(await adjust({ variantId: 'abc' })).toMatchObject({ status: 400 });
  await api.dispose();

  expect(await db.stock(v.id)).toBe(before);
  expect(await db.movements(v.id)).toHaveLength(movements);
  expect(await auditSince(mark, 'stock.adjust')).toHaveLength(0);
});
