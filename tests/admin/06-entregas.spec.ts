// Entregas: valor del domicilio y municipios donde se entrega. Lo que se guarda en el panel es lo que
// publica el catálogo y lo que cobra (o rechaza) el checkout.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { API_ORIGIN } from '../setup/env';
import {
  actionError, auditMark, auditSince, callAction, catalogSnapshot, ensureOwnerState, formatCOP, ownerApi, ownerRow, restoreCatalog, restoreStock, stockSnapshot,
  type CatalogSnapshot, type StockSnapshot,
} from '../helpers/admin';
import { db } from '../helpers/db';
import { customer, delivery, lata, postCheckout, seed, startOrder } from '../helpers/shop';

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
// El domicilio (y lo demás del catálogo) vuelve a como estaba después de cada prueba.
test.afterEach(async () => {
  await restoreStock(stock);
  await restoreCatalog(snapshot);
});

const SAVED = 'Guardado.';
const fee = (page: Page) => page.getByLabel(/Valor del domicilio/);
const city = (page: Page, name: string) => page.getByRole('checkbox', { name, exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Guardar', exact: true }).click();
const publicDelivery = async (request: APIRequestContext) =>
  ((await (await request.get(`${API_ORIGIN}/api/catalog`)).json()) as { delivery: { fee: number | null; cities: string[]; note: string } }).delivery;
const drink = () => ({ variantId: lata('detox').id, qty: 2 });
const tryCheckout = async (request: APIRequestContext, body: Record<string, unknown>) => {
  const res = await postCheckout(request, { consent: true, customer: customer('entregas'), ...body });
  return { status: res.status(), error: ((await res.json()) as { error?: string }).error };
};

test('cambiar el valor del domicilio y la nota: lo publica el catálogo y se cobra en el siguiente pedido', async ({ page, request }) => {
  const before = await db.delivery();
  const mark = await auditMark();
  await page.goto('/admin/entregas');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Domicilio');
  await expect(fee(page)).toHaveValue(String(before.fee));
  await expect(page.getByText(`Hoy: ${formatCOP(before.fee!)}.`)).toBeVisible();
  for (const c of before.cities) await expect(city(page, c)).toBeChecked();

  await fee(page).fill('9500');
  await page.getByLabel('Nota para el cliente (opcional)').fill('Entregamos el mismo día en Armenia.');
  await save(page);
  await expect(page.locator('.alert-ok')).toHaveText(SAVED);
  // Junto al aviso, el botón grande para publicar de una vez (P5): guardar no publica solo.
  await expect(page.locator('.publish-now')).toContainText('La web todavía muestra la versión anterior.');
  await expect(page.getByRole('button', { name: 'Publicar ahora' })).toBeVisible();
  await expect(fee(page)).toHaveValue('9500');
  await expect(page.getByText(`Hoy: ${formatCOP(9500)}.`)).toBeVisible();

  expect(await db.delivery()).toEqual({ fee: 9500, cities: before.cities, note: 'Entregamos el mismo día en Armenia.' });
  expect(await publicDelivery(request)).toEqual({ fee: 9500, cities: before.cities, note: 'Entregamos el mismo día en Armenia.' });

  const order = await db.order((await startOrder(request, { items: [drink()] })).id);
  expect(order).toMatchObject({ subtotal: 20000, delivery_fee: 9500, total: 29500 });
  // Los e-books no llevan domicilio.
  const digital = await db.order((await startOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] })).id);
  expect(digital).toMatchObject({ delivery_fee: 0, total: seed().ebook.price });

  expect(await auditSince(mark, 'delivery.save')).toMatchObject([
    { entity: 'setting', entity_id: 'delivery', user_id: (await ownerRow()).id, before: { fee: before.fee }, after: { fee: 9500, note: 'Entregamos el mismo día en Armenia.' } },
  ]);
});

test('con 0 el domicilio es gratis: el pedido solo cobra los productos', async ({ page, request }) => {
  await page.goto('/admin/entregas');
  await fee(page).fill('0');
  await save(page);
  await expect(page.locator('.alert-ok')).toHaveText(SAVED);
  await expect(page.getByText('Hoy: gratis.')).toBeVisible();
  expect((await publicDelivery(request)).fee).toBe(0);
  const order = await db.order((await startOrder(request, { items: [drink()] })).id);
  expect(order).toMatchObject({ subtotal: 20000, delivery_fee: 0, total: 20000 });
});

test('desmarcar un municipio lo saca de la web y el checkout lo rechaza; al marcarlo vuelve', async ({ page, request }) => {
  const before = await db.delivery();
  await page.goto('/admin/entregas');
  await city(page, 'Salento').uncheck();
  await city(page, 'Génova').uncheck();
  await save(page);
  await expect(page.locator('.alert-ok')).toHaveText(SAVED);
  await expect(city(page, 'Salento')).not.toBeChecked();
  await expect(city(page, 'Armenia')).toBeChecked();

  const left = before.cities.filter((c) => c !== 'Salento' && c !== 'Génova');
  expect((await publicDelivery(request)).cities).toEqual(left);
  expect(await tryCheckout(request, { items: [drink()], delivery: delivery('Salento') })).toEqual({ status: 400, error: 'Por ahora no hacemos entregas en Salento.' });
  expect((await tryCheckout(request, { items: [drink()], delivery: delivery('Armenia') })).status).toBe(201);
  // Un e-book se puede comprar desde cualquier parte: no lleva entrega.
  expect((await tryCheckout(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] })).status).toBe(201);

  await city(page, 'Salento').check();
  await save(page);
  await expect(page.locator('.alert-ok')).toHaveText(SAVED);
  expect((await publicDelivery(request)).cities).toContain('Salento');
  const order = await startOrder(request, { items: [drink()], delivery: delivery('Salento') });
  expect((await db.order(order.id)).city).toBe('Salento');
  // Fuera del Quindío nunca se entrega, esté como esté la configuración.
  expect((await tryCheckout(request, { items: [drink()], delivery: delivery('Pereira') })).status).toBe(400);
});

test('no guarda una configuración sin municipios, con valor negativo, con decimales o con un municipio de otra parte', async ({ page, request }) => {
  const before = await db.delivery();
  const mark = await auditMark();
  await page.goto('/admin/entregas');
  for (const c of before.cities) await city(page, c).uncheck();
  await save(page);
  await expect(page.locator('.alert-bad')).toHaveText('Elige al menos un municipio.');
  await expect(page.locator('.alert-ok')).toHaveCount(0);

  const api = await ownerApi();
  const saveDelivery = async (input: Record<string, unknown>) => actionError(await callAction(api, 'catalog.saveDelivery', { fee: 7000, cities: ['Armenia'], ...input }));
  expect(await saveDelivery({ fee: -1 })).toMatchObject({ status: 400 });
  expect(await saveDelivery({ fee: 2500.5 })).toMatchObject({ status: 400 });
  expect(await saveDelivery({ fee: 'gratis' })).toMatchObject({ status: 400 });
  expect(await saveDelivery({ fee: 1_000_001 })).toMatchObject({ status: 400 });
  expect(await saveDelivery({ cities: ['Armenia', 'Pereira'] })).toMatchObject({ status: 400 });
  expect(await saveDelivery({ cities: [] })).toEqual({ status: 400, code: 'BAD_REQUEST', message: 'Elige al menos un municipio.' });
  expect(await saveDelivery({ note: 'x'.repeat(201) })).toMatchObject({ status: 400 });
  await api.dispose();

  expect(await db.delivery()).toEqual(before);
  expect(await publicDelivery(request)).toEqual(before);
  expect(await auditSince(mark, 'delivery.save')).toHaveLength(0);
});

test('mientras el domicilio no tenga valor, el panel lo advierte y las bebidas no se pueden pagar; al ponerlo se destraba', async ({ page, request }) => {
  const before = await db.delivery();
  await db.setDelivery({ fee: null, cities: before.cities, note: '' });
  await page.goto('/admin/entregas');
  await expect(page.locator('.alert-warn')).toHaveText('El domicilio no tiene precio todavía: hasta que lo pongas, las bebidas no se pueden pagar en línea.');
  await expect(fee(page)).toHaveValue('');
  expect((await publicDelivery(request)).fee).toBeNull();
  expect(await tryCheckout(request, { items: [drink()], delivery: delivery() })).toEqual({
    status: 503,
    error: 'Por ahora coordinamos los domicilios por WhatsApp. Escríbenos al 311 366 7282.',
  });
  expect((await tryCheckout(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] })).status).toBe(201);

  await fee(page).fill('6000');
  await save(page);
  await expect(page.locator('.alert-ok')).toHaveText(SAVED);
  await expect(page.locator('.alert-warn')).toHaveCount(0);
  const order = await db.order((await startOrder(request, { items: [drink()] })).id);
  expect(order.delivery_fee).toBe(6000);
});
