// Inicio del panel: los números del resumen salen de la base y se mueven con cada pedido.
// La base no está vacía (otras pruebas dejan pedidos), así que todo se compara contra una consulta
// directa y contra el cambio que produce cada pedido de prueba.
import { expect, test, type Page } from '@playwright/test';
import { DELIVERY_FEE, EBOOK_PRICE, SITE_ORIGIN } from '../setup/env';
import { callAction, ensureOwnerState, formatCOP, ownerApi, pesos, restoreStock, stockSnapshot, type StockSnapshot } from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, lata, paidOrder, seed, settle, startOrder } from '../helpers/shop';

let stock: StockSnapshot;
test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
});
test.afterAll(async () => {
  await restoreStock(stock);
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});

const kpi = (page: Page, title: string) => page.locator('article.kpi').filter({ hasText: title });
const listCard = (page: Page, title: string) => page.locator('article.list-card').filter({ has: page.getByRole('heading', { name: title }) });

// Lo mismo que calcula el panel, consultado directo.
const TODAY = sql`(now() at time zone 'America/Bogota')::date`;
const PAID_DAY = sql`(paid_at at time zone 'America/Bogota')::date`;
async function fromDb() {
  const [today] = await sql<{ total: number; n: number }[]>`select coalesce(sum(total), 0)::int as total, count(*)::int as n from "order" where status = 'paid' and ${PAID_DAY} = ${TODAY}`;
  const [week] = await sql<{ total: number; n: number }[]>`select coalesce(sum(total), 0)::int as total, count(*)::int as n from "order" where status = 'paid' and ${PAID_DAY} >= ${TODAY} - 6`;
  const [ship] = await sql<{ n: number }[]>`select count(*)::int as n from "order" where status = 'paid' and fulfillment in ('pending', 'preparing', 'dispatched')`;
  // El menú cuenta lo mismo que el inicio y la pestaña (auditoría del 15 dic 2026, P7: antes el menú no
  // contaba los pedidos "En camino" y mostraba un número distinto).
  const menu = ship;
  const [attention] = await sql<{ n: number; charged: number }[]>`
    select count(*)::int as n, coalesce(sum(total) filter (where paid_at is not null or mp_status = 'processed'), 0)::int as charged from "order" where status = 'attention'`;
  return { today, week, toShip: ship.n, menu: menu.n, attention: attention.n, charged: attention.charged };
}

async function onScreen(page: Page) {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Olga.');
  const read = async (title: string) => ({
    value: pesos(await kpi(page, title).locator('.kpi-value').textContent()),
    sub: (await kpi(page, title).locator('.kpi-sub').textContent())!.trim(),
  });
  const today = await read('Ventas de hoy');
  const week = await read('Últimos 7 días');
  const toShip = await read('Por despachar');
  const badge = page.locator('aside.sidebar .nav-count');
  return {
    today: { total: today.value, n: pesos(today.sub), sub: today.sub },
    week: { total: week.value, n: pesos(week.sub), sub: week.sub },
    toShip: toShip.value,
    toShipSub: toShip.sub,
    menu: (await badge.count()) ? pesos(await badge.textContent()) : 0,
    hello: (await page.locator('section.hello p.muted').textContent())!.trim(),
  };
}

test('ventas de hoy y de los últimos 7 días coinciden con la base y suben con cada pedido pagado', async ({ page, request }) => {
  const before = await onScreen(page);
  const dbBefore = await fromDb();
  expect(before.today).toMatchObject(dbBefore.today);
  expect(before.week).toMatchObject(dbBefore.week);

  // Dos pagados (bebidas con domicilio y un e-book), uno sin pagar y uno rechazado.
  const drinks = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 2 }] });
  const ebook = await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] });
  await startOrder(request, { items: [{ variantId: lata('sunset').id, qty: 1 }] });
  await settle(await startOrder(request, { items: [{ variantId: lata('sunset').id, qty: 1 }] }), 'rejected');
  const sold = 2 * lata('detox').price + DELIVERY_FEE + EBOOK_PRICE;
  expect((await db.order(drinks.id)).total + (await db.order(ebook.id)).total).toBe(sold);

  const after = await onScreen(page);
  expect(after.today.total - before.today.total).toBe(sold);
  expect(after.today.n - before.today.n).toBe(2);
  expect(after.week.total - before.week.total).toBe(sold);
  expect(after.week.n - before.week.n).toBe(2);
  const dbAfter = await fromDb();
  expect(after.today).toMatchObject(dbAfter.today);
  expect(after.week).toMatchObject(dbAfter.week);
  await expect(kpi(page, 'Ventas de hoy').locator('.kpi-value')).toHaveText(formatCOP(dbAfter.today.total));
  await expect(kpi(page, 'Ventas de hoy').locator('.kpi-sub')).toHaveText(dbAfter.today.n === 1 ? '1 pedido pagado' : `${dbAfter.today.n} pedidos pagados`);
  // La gráfica describe los 7 días y termina en el de hoy.
  const chart = await page.locator('svg.bars').getAttribute('aria-label');
  expect(chart!.split(', ')).toHaveLength(7);
  expect(pesos(chart!.split(', ')[6])).toBe(dbAfter.today.total);

  // Un pago de ayer sigue en la semana pero no en "hoy"; uno de hace 8 días sale de las dos; un reembolso resta.
  await sql`update "order" set paid_at = now() - interval '1 day' where id = ${drinks.id}`;
  let moved = await onScreen(page);
  expect(moved.today.total).toBe(after.today.total - (2 * lata('detox').price + DELIVERY_FEE));
  expect(moved.today.n).toBe(after.today.n - 1);
  expect(moved.week).toMatchObject({ total: after.week.total, n: after.week.n });
  await sql`update "order" set paid_at = now() - interval '8 days' where id = ${drinks.id}`;
  moved = await onScreen(page);
  expect(moved.week.total).toBe(after.week.total - (2 * lata('detox').price + DELIVERY_FEE));
  expect(moved.week.n).toBe(after.week.n - 1);

  const api = await ownerApi();
  expect((await callAction(api, 'orders.refund', { orderId: ebook.id })).ok()).toBe(true);
  await api.dispose();
  const refunded = await onScreen(page);
  expect(refunded.today.total).toBe(moved.today.total - EBOOK_PRICE);
  expect(refunded.today.n).toBe(moved.today.n - 1);
  expect(refunded.today).toMatchObject((await fromDb()).today);
});

test('por despachar: cuenta los pagados que faltan por entregar y baja al entregar', async ({ page, request }) => {
  const before = await onScreen(page);
  const dbBefore = await fromDb();
  expect(before.toShip).toBe(dbBefore.toShip);
  expect(before.menu).toBe(dbBefore.menu);

  const order = await paidOrder(request, { items: [{ variantId: lata('pink-cloud').id, qty: 1 }], customer: customer('despacho') });
  // Ni un e-book pagado ni un pedido sin pagar cuentan como entrega pendiente.
  await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }] });
  await startOrder(request, { items: [{ variantId: lata('pink-cloud').id, qty: 1 }] });

  let now = await onScreen(page);
  expect(now.toShip).toBe(before.toShip + 1);
  expect(now.menu).toBe(before.menu + 1);
  expect(now.toShipSub).toBe('pedidos esperando entrega');
  expect(now.hello).toBe(now.toShip === 1 ? 'Tienes 1 pedido por despachar.' : `Tienes ${now.toShip} pedidos por despachar.`);
  await expect(page.locator('aside.sidebar .nav-count')).toHaveAttribute('aria-label', `${now.menu} por despachar`);

  // El mismo número en el inicio, en el menú, en la barra del celular y en la pestaña de Pedidos.
  const everywhere = async (expected: number, when: string) => {
    const seen = await onScreen(page);
    expect({ inicio: seen.toShip, menu: seen.menu }, when).toEqual({ inicio: expected, menu: expected });
    await page.goto('/admin/pedidos');
    const tab = page.getByRole('navigation', { name: 'Vistas' }).getByRole('link', { name: /^Por despachar/ }).locator('.count');
    if (expected === 0) await expect(tab, when).toHaveCount(0);
    else await expect(tab, when).toHaveText(String(expected));
    await expect(page.locator('tr.link-row'), when).toHaveCount(Math.min(expected, 50));
  };
  await everywhere(before.toShip + 1, 'recién pagado');

  const api = await ownerApi();
  // En camino: todavía no se ha entregado, así que sigue contando en todas partes.
  expect((await callAction(api, 'orders.setFulfillment', { orderId: order.id, fulfillment: 'dispatched' })).ok()).toBe(true);
  await everywhere(before.toShip + 1, 'en camino');
  now = await onScreen(page);
  expect(now.toShip).toBe(before.toShip + 1);
  expect(now.menu).toBe(before.menu + 1);

  expect((await callAction(api, 'orders.setFulfillment', { orderId: order.id, fulfillment: 'delivered' })).ok()).toBe(true);
  await api.dispose();
  now = await onScreen(page);
  expect(now.toShip).toBe(before.toShip);
  expect(now.menu).toBe(before.menu);
  expect({ toShip: now.toShip, menu: now.menu }).toEqual({ toShip: (await fromDb()).toShip, menu: (await fromDb()).menu });
  if (now.toShip === 0) expect(now.hello).toBe('No hay pedidos pendientes por despachar. Todo al día.');
});

test('la lista "Por despachar" muestra primero los pagados hace más tiempo', async ({ page, request }) => {
  const who = customer('antiguo');
  const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: who });
  // Se envejece su pago para que quede de primero en la lista (son los 5 más antiguos).
  await sql`update "order" set paid_at = '2020-01-01' where id = ${order.id}`;
  try {
    await page.goto('/admin');
    const first = listCard(page, 'Por despachar').locator('ul.list > li').first();
    await expect(first).toContainText(who.name);
    await expect(first).toContainText(`Armenia · ${order.number}`);
    await expect(first).toContainText(formatCOP(lata('detox').price + DELIVERY_FEE));
    await expect(first.locator('.badge')).toHaveText('Por preparar');
    expect(await listCard(page, 'Por despachar').locator('ul.list > li').count()).toBeLessThanOrEqual(5);
    await first.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/admin/pedidos/${order.id}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(order.number);
  } finally {
    // Entregado: deja de aparecer y no estorba a las demás pruebas.
    await sql`update "order" set fulfillment = 'delivered', paid_at = now() where id = ${order.id}`;
  }
});

test('pedidos que requieren atención: aviso con la cuenta y enlace a la vista', async ({ page, request }) => {
  const { attention: before, charged: chargedBefore } = await fromDb();
  const salesBefore = (await fromDb()).today;
  await page.goto('/admin');
  if (before === 0) await expect(page.locator('a.attention')).toHaveCount(0);
  else await expect(page.locator('a.attention')).toContainText(before === 1 ? '1 pedido necesita tu revisión.' : `${before} pedidos necesitan tu revisión.`);

  // Mercado Pago reporta un monto distinto al del pedido: queda para revisar.
  const order = await startOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }], customer: customer('atencion') });
  await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
  await mocks.webhook(order.mpOrderId);
  expect((await db.order(order.id)).status).toBe('attention');
  try {
    await page.goto('/admin');
    const banner = page.locator('a.attention');
    await expect(banner).toContainText(before + 1 === 1 ? '1 pedido necesita tu revisión.' : `${before + 1} pedidos necesitan tu revisión.`);
    // Dice cuánta plata hay cobrada en esos pedidos, sin sumarla a las ventas (P2).
    await expect(banner).toContainText(`Ya se cobraron ${formatCOP(chargedBefore + EBOOK_PRICE)} que todavía no cuentan en las ventas.`);
    expect((await fromDb()).today).toEqual(salesBefore);
    await expect(kpi(page, 'Ventas de hoy').locator('.kpi-value')).toHaveText(formatCOP(salesBefore.total));
    await banner.click();
    await expect(page).toHaveURL(/\/admin\/pedidos\?vista=atencion$/);
    await expect(page.getByRole('link', { name: order.number, exact: true })).toBeVisible();
    // Estos pedidos no cuentan como venta.
    expect((await fromDb()).attention).toBe(before + 1);
  } finally {
    // Se resuelve (reembolso) para no dejar el aviso encendido.
    const api = await ownerApi();
    await callAction(api, 'orders.refund', { orderId: order.id });
    await api.dispose();
  }
  expect((await db.order(order.id)).status).toBe('refunded');
  expect((await fromDb()).attention).toBe(before);
});

test('stock bajo: aparece la variante que llega a su alerta y "Agotado" cuando no queda', async ({ page }) => {
  const v = lata('americano-ice');
  const original = await db.stock(v.id);
  const [{ low }] = await sql<{ low: number }[]>`select low_stock as low from variant where id = ${v.id}`;
  const card = listCard(page, 'Stock bajo');
  const row = card.locator('li').filter({ hasText: 'Americano Ice' });
  try {
    await db.setStock(v.id, low + 20);
    await page.goto('/admin');
    await expect(row).toHaveCount(0);

    await db.setStock(v.id, 1);
    await page.reload();
    await expect(row).toContainText('Lata 330 ml');
    await expect(row.locator('.badge')).toHaveText('Quedan 1');

    await db.setStock(v.id, 0);
    await page.reload();
    await expect(row.locator('.badge')).toHaveText('Agotado');
    // Va de primero: la lista se ordena por lo que menos queda.
    await expect(card.locator('li').first()).toContainText(/Agotado/);
    expect(await card.locator('li').count()).toBeLessThanOrEqual(6);

    // Un producto sin publicar no alarma aunque esté en cero.
    await sql`update product set status = 'draft' where id = (select product_id from variant where id = ${v.id})`;
    await page.reload();
    await expect(row).toHaveCount(0);
  } finally {
    await sql`update product set status = 'active' where id = (select product_id from variant where id = ${v.id})`;
    await db.setStock(v.id, original);
  }
  await card.getByRole('link', { name: 'Inventario' }).click();
  await expect(page).toHaveURL(/\/admin\/inventario$/);
});

test('pedidos recientes, accesos rápidos y estado de seguridad', async ({ page, request }) => {
  const who = customer('reciente');
  const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 3 }], customer: who });
  await page.goto('/admin');
  const recent = listCard(page, 'Pedidos recientes');
  const first = recent.locator('ul.list > li').first();
  await expect(first).toContainText(who.name);
  await expect(first).toContainText(order.number);
  await expect(first).toContainText(formatCOP(3 * lata('detox').price + DELIVERY_FEE));
  await expect(first.locator('.badge')).toHaveText('Esperando pago');
  expect(await recent.locator('ul.list > li').count()).toBeLessThanOrEqual(6);

  await settle(order, 'approved');
  await page.reload();
  await expect(first.locator('.badge')).toHaveText('Pagado');
  await expect(recent.getByRole('link', { name: 'Historial' })).toHaveAttribute('href', '/admin/pedidos?vista=todos');

  const quick = page.locator('section.hello .quick');
  await expect(quick.getByRole('link', { name: 'Ver pedidos' })).toHaveAttribute('href', '/admin/pedidos');
  await expect(quick.getByRole('link', { name: 'Cargar stock' })).toHaveAttribute('href', '/admin/inventario');
  await expect(quick.getByRole('link', { name: 'Ver la web' })).toHaveAttribute('href', SITE_ORIGIN);

  const security = page.locator('article.security');
  await expect(security).toContainText('Verificación en dos pasos activa');
  await expect(security.getByRole('link', { name: 'Activa la entrada con huella o rostro' })).toHaveAttribute('href', '/admin/cuenta');

  await first.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/admin/pedidos/${order.id}$`));
});
