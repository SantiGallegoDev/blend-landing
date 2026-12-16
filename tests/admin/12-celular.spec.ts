// El panel en un celular (390 px de ancho, como un iPhone). Auditoría del 15 dic 2026, P20 a P26:
// Pedidos e Inventario se salían de la pantalla, el botón de publicar no tenía texto, "Guardar cambios"
// quedaba al final de cinco pantallas, la dirección del pedido estaba abajo y los botones eran muy chicos.
import { expect, test, type Page } from '@playwright/test';
import { OWNER_STATE } from '../setup/env';
import {
  NO_SESSION, catalogSnapshot, createStaff, ensureOwnerState, ownerApi, callAction, pageAs, removeStaff, restoreCatalog, restoreStock, seedInvitation, staffEmail,
  stockSnapshot, type CatalogSnapshot, type Staff, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, lata, paidOrder, seed, sixPack, startOrder, type Started } from '../helpers/shop';

const PHONE = { width: 390, height: 844 };
test.use({ viewport: PHONE, hasTouch: true });

let stock: StockSnapshot;
let snapshot: CatalogSnapshot;
let paid: Started;
let review: Started;
let helper: Staff;
let rookie: Staff;
let invitation: { id: string; token: string; url: string };

test.beforeAll(async ({ request }) => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  snapshot = await catalogSnapshot();
  // Un pedido con textos largos (los que más ensanchan una página) y uno en revisión.
  paid = await paidOrder(request, {
    items: [{ variantId: lata('detox').id, qty: 2 }, { variantId: seed().ebook.variantId, qty: 1 }],
    bundles: [{ bundleId: sixPack().id, picks: [{ variantId: lata('detox').id, qty: 3 }, { variantId: lata('pink-cloud').id, qty: 3 }] }],
    customer: { name: 'María Fernanda de los Ángeles Restrepo Londoño', email: 'maria.fernanda.restrepo.londono.de.los.angeles@correo-muy-largo-de-prueba.test', phone: '300 123 4567' },
    delivery: { city: 'La Tebaida', address: 'Conjunto Residencial Bosques de la Hacienda, torre 12, apartamento 1204, kilómetro 3 vía al aeropuerto', notes: 'Portería principal; preguntar por la señora María Fernanda' },
  });
  // "Por despachar" va del más antiguo al más nuevo: este queda de primero en la lista
  // (otras pruebas dejan pedidos pagados "hace 8 días").
  await sql`update "order" set paid_at = now() - interval '45 days' where id = ${paid.id}`;
  review = await startOrder(request, { items: [{ variantId: lata('sunset').id, qty: 1 }], customer: customer('celular-revision') });
  await mocks.setMpOrder(review.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
  await mocks.webhook(review.mpOrderId);
  helper = await createStaff('operador', { name: 'Óscar Ayudante del Celular', tag: 'celular' });
  rookie = await createStaff('admin', { twoFactor: false, tag: 'celular-sin2fa' });
  invitation = await seedInvitation(staffEmail('celular-invitada'), 'admin');
  // Con cambios sin publicar, para que el aviso fijo esté en todas las páginas.
  await sql`insert into setting (key, value) values ('catalog_changed_at', ${sql.json(new Date().toISOString())}) on conflict (key) do update set value = excluded.value`;
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
test.afterAll(async () => {
  const api = await ownerApi();
  await callAction(api, 'orders.refund', { orderId: review.id });
  await api.dispose();
  await sql`update "order" set fulfillment = 'delivered' where id = ${paid.id}`;
  await sql`delete from invitation where id = ${invitation.id}`;
  await removeStaff(helper, rookie);
  await restoreCatalog(snapshot);
  await restoreStock(stock);
});

// Nada se sale de la pantalla: ni la página entera, ni una tabla que haya que deslizar de lado.
async function expectFits(page: Page, where: string) {
  const report = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const name = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}`;
    const scrollers = [...document.querySelectorAll<HTMLElement>('main *')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX) && el.getClientRects().length > 0)
      .map(name);
    const outside = [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.right > width + 1;
      })
      .slice(0, 6)
      .map(name);
    return { width, page: document.documentElement.scrollWidth, scrollers, outside };
  });
  // "soft": revisa todas las páginas y al final dice todas las que fallan, no solo la primera.
  expect.soft(report.page, `${where}: la página mide ${report.page} px en una pantalla de ${report.width} px. Se salen: ${report.outside.join(', ')}`).toBeLessThanOrEqual(report.width);
  expect.soft(report.scrollers, `${where}: hay que deslizar de lado dentro de`).toEqual([]);
}

// Botones de al menos 44 px de alto y campos con letra de 16 px (con menos, el iPhone acerca la pantalla al tocarlos).
async function expectTouchFriendly(page: Page, where: string) {
  const report = await page.evaluate(() => {
    const visible = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const label = (el: HTMLElement) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
    const small = [...document.querySelectorAll<HTMLElement>('main .btn, main button.publish-btn, main .tabs a')]
      .filter(visible)
      .filter((el) => el.getBoundingClientRect().height < 43.5)
      .map((el) => `${label(el)} (${Math.round(el.getBoundingClientRect().height)} px)`);
    const tiny = [...document.querySelectorAll<HTMLElement>('main input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=color]), main select, main textarea')]
      .filter(visible)
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => `${label(el)} (${getComputedStyle(el).fontSize})`);
    const boxes = [...document.querySelectorAll<HTMLElement>('main input[type=checkbox], main input[type=radio]')]
      .filter(visible)
      .filter((el) => el.getBoundingClientRect().width < 23.5)
      .map((el) => `${label(el)} (${Math.round(el.getBoundingClientRect().width)} px)`);
    return { small, tiny, boxes };
  });
  expect.soft(report.small, `${where}: botones de menos de 44 px de alto`).toEqual([]);
  expect.soft(report.tiny, `${where}: campos con letra de menos de 16 px`).toEqual([]);
  expect.soft(report.boxes, `${where}: casillas de menos de 24 px`).toEqual([]);
}

test('ninguna página del panel se sale de la pantalla ni obliga a deslizar de lado', async ({ page }) => {
  page.on('dialog', (d) => void d.accept().catch(() => {}));
  const drink = (await sql<{ id: string }[]>`select id from product where slug = 'detox'`)[0].id;
  const paths: [string, string][] = [
    ['/admin', 'Inicio'],
    ['/admin/pedidos', 'Pedidos por despachar'],
    ['/admin/pedidos?vista=todos', 'Todos los pedidos'],
    ['/admin/pedidos?vista=atencion', 'Pedidos en revisión'],
    ['/admin/pedidos?vista=todos&q=nadie-con-este-nombre', 'Búsqueda sin resultados'],
    [`/admin/pedidos?vista=todos&q=${encodeURIComponent(paid.customer.email)}`, 'Búsqueda con resultados'],
    [`/admin/pedidos/${paid.id}`, 'Pedido pagado'],
    [`/admin/pedidos/${review.id}`, 'Pedido en revisión'],
    ['/admin/productos', 'Productos'],
    [`/admin/productos/${drink}`, 'Editor de bebida'],
    [`/admin/productos/${seed().ebook.productId}`, 'Editor de e-book'],
    [`/admin/productos/combos/${sixPack().id}`, 'Editor de combo'],
    ['/admin/inventario', 'Inventario'],
    ['/admin/entregas', 'Domicilio'],
    ['/admin/alertas', 'Alertas'],
    ['/admin/usuarios', 'Usuarios'],
    ['/admin/actividad', 'Actividad'],
    ['/admin/cuenta', 'Mi cuenta'],
    ['/admin/pedidos/11111111-2222-4333-8444-555555555555', 'Página que no existe'],
  ];
  for (const [path, where] of paths) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }), where).toBeVisible();
    await expectFits(page, where);
    await expectTouchFriendly(page, where);
    // El aviso de cambios sin publicar dice "Publicar" con todas las letras, también en el celular (P21).
    const publish = page.getByRole('button', { name: 'Publicar cambios' });
    await expect(publish, where).toBeVisible();
    await expect(publish, where).toContainText('Publicar cambios');
    const box = (await publish.boundingBox())!;
    expect(box.x + box.width, `${where}: el botón de publicar cabe en la pantalla`).toBeLessThanOrEqual(PHONE.width);
  }
});

test('las pantallas sin menú (entrar, invitación, activar la verificación, sin permiso) también caben', async ({ browser }) => {
  const anonymous = await pageAs(browser, NO_SESSION);
  await anonymous.setViewportSize(PHONE);
  for (const [path, where] of [['/admin/login', 'Entrar'], [invitation.url, 'Invitación']] as const) {
    await anonymous.goto(path);
    await expect(anonymous.getByRole('heading', { level: 1 }), where).toBeVisible();
    await expectFits(anonymous, where);
    await expectTouchFriendly(anonymous, where);
  }
  await anonymous.context().close();

  const pending = await pageAs(browser, rookie);
  await pending.setViewportSize(PHONE);
  await pending.goto('/admin');
  await expect(pending).toHaveURL(/\/admin\/seguridad\/activar$/);
  await expectFits(pending, 'Activar la verificación en dos pasos');
  await expectTouchFriendly(pending, 'Activar la verificación en dos pasos');
  await pending.context().close();

  // Una cuenta de ayudante: lo que no puede abrir se explica dentro del panel, y también cabe.
  const staff = await pageAs(browser, helper);
  await staff.setViewportSize(PHONE);
  for (const [path, where] of [['/admin', 'Inicio de ayudante'], ['/admin/pedidos', 'Pedidos de ayudante'], ['/admin/usuarios', 'Sin permiso']] as const) {
    await staff.goto(path);
    await expect(staff.getByRole('heading', { level: 1 }), where).toBeVisible();
    await expectFits(staff, where);
  }
  await staff.context().close();
});

test('pedidos e inventario se ven como tarjetas, con el siguiente paso a la mano', async ({ page }) => {
  await page.goto('/admin/pedidos');
  // Sin encabezados de tabla ni columnas: cada pedido es una tarjeta que cabe entera.
  await expect(page.locator('table.ship thead')).not.toBeInViewport();
  const row = page.locator('tr.link-row').filter({ has: page.getByRole('link', { name: paid.number, exact: true }) });
  // El más antiguo va de primero, con hace cuánto se pagó.
  await expect(page.locator('table.ship tbody tr').first().getByRole('link', { name: paid.number, exact: true })).toBeVisible();
  await expect(row).toContainText('Pagado hace 45 días');
  const box = (await row.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await expect(row).toContainText('La Tebaida');
  await expect(row).toContainText('2 × Detox');
  const next = row.getByRole('button', { name: `Empezar a preparar: ${paid.number}` });
  await expect(next).toBeVisible();
  expect((await next.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await page.goto('/admin/inventario');
  await expect(page.locator('table.stock thead')).not.toBeInViewport();
  const item = page.locator('table.stock tbody tr').first();
  const itemBox = (await item.boundingBox())!;
  expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(PHONE.width);
  await expect(item.getByRole('button', { name: 'Aplicar' })).toBeVisible();
});

test('en el pedido, el cliente y la dirección van arriba, con WhatsApp y llamada como botones', async ({ page }) => {
  await page.goto(`/admin/pedidos/${paid.id}`);
  const section = (title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const top = async (title: string) => (await section(title).boundingBox())!.y;
  const [client, deliveryCard, items, payment] = [await top('Cliente'), await top('Entrega'), await top('Productos'), await top('Pago')];
  expect(client).toBeLessThan(deliveryCard);
  expect(deliveryCard).toBeLessThan(items);
  expect(items).toBeLessThan(payment);
  // La dirección se ve sin bajar.
  await expect(section('Cliente').getByText('Conjunto Residencial Bosques de la Hacienda', { exact: false })).toBeInViewport();

  const whatsapp = section('Cliente').getByRole('link', { name: 'WhatsApp' });
  const call = section('Cliente').getByRole('link', { name: 'Llamar' });
  await expect(call).toHaveAttribute('href', 'tel:+573001234567');
  expect(await whatsapp.getAttribute('href')).toMatch(/^https:\/\/wa\.me\/573001234567\?text=/);
  for (const link of [whatsapp, call]) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // El paso siguiente de la entrega es un botón grande.
  const next = section('Entrega').getByRole('button', { name: 'Empezar a preparar' });
  expect((await next.boundingBox())!.height).toBeGreaterThanOrEqual(48);
});

test('en el editor de producto "Guardar cambios" está siempre a la vista y las variantes son tarjetas', async ({ page }) => {
  page.on('dialog', (d) => void d.accept().catch(() => {}));
  const drink = (await sql<{ id: string }[]>`select id from product where slug = 'detox'`)[0].id;
  await page.goto(`/admin/productos/${drink}`);
  const save = page.getByRole('button', { name: 'Guardar cambios' });
  await expect(save).toBeInViewport();
  // A mitad de página y al final sigue ahí, sin tapar el menú de abajo.
  for (const y of [1200, 2400, 100_000]) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await expect(save, `con la página en ${y}`).toBeInViewport({ ratio: 1 });
    const tabbar = (await page.getByRole('navigation', { name: 'Menú' }).boundingBox())!;
    const box = (await save.boundingBox())!;
    expect(box.y + box.height, `con la página en ${y}: no queda debajo del menú`).toBeLessThanOrEqual(tabbar.y);
  }
  await expect(page.locator('table.variants thead')).not.toBeInViewport();
  const variant = page.locator('#variants tr').first();
  const box = (await variant.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  // Cada dato dice qué es sin depender del encabezado de la tabla.
  await expect(variant.locator('td[data-label="Precio (COP)"]')).toBeVisible();

  // La lista de productos muestra precio y existencias (P24).
  await page.goto('/admin/productos');
  const product = page.getByRole('link', { name: /^\s*Detox/ });
  await expect(product.locator('.pprice')).toBeVisible();
  await expect(product.locator('.pstock')).toBeVisible();
  await expect(product.locator('.pstock')).toContainText('en stock');
});

test('en usuarios, cada cuenta es una tarjeta y "Desactivar" queda dentro de la pantalla', async ({ page }) => {
  await page.goto('/admin/usuarios');
  const row = page.locator('tr').filter({ hasText: helper.email });
  await expect(row).toBeVisible();
  const button = row.getByRole('button', { name: 'Desactivar' });
  await expect(button).toBeVisible();
  const box = (await button.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  expect(box.height).toBeGreaterThanOrEqual(44);
});

test('el panel sigue igual en el computador: tablas con sus columnas y sin barra de guardar flotante', async ({ browser }) => {
  const page = await pageAs(browser, OWNER_STATE);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/admin/pedidos');
  await expect(page.locator('table.ship thead')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Siguiente paso' })).toBeVisible();
  await page.goto('/admin/inventario');
  await expect(page.locator('table.stock thead')).toBeVisible();
  const drink = (await sql<{ id: string }[]>`select id from product where slug = 'detox'`)[0].id;
  await page.goto(`/admin/productos/${drink}`);
  await expect(page.locator('table.variants thead')).toBeVisible();
  expect(await page.locator('.savebar').evaluate((el) => getComputedStyle(el).position)).toBe('static');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.context().close();
});
