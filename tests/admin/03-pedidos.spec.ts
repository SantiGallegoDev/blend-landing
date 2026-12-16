// Pedidos en el panel: lista, detalle y todo lo que el equipo puede hacer con un pedido
// (entrega, notas, cancelar, reembolsar, reenviar e-books, resolver los que piden revisión).
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, EBOOK_PRICE, OWNER, TEAM_EMAIL } from '../setup/env';
import {
  actionError, auditMark, auditSince, callAction, createStaff, ensureOwnerState, formatCOP, ownerApi, ownerRow, pageAs, removeStaff, restoreStock, stockSnapshot,
  type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { linksIn, printedEmails, waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { customer, delivery, lata, litro, paidOrder, publicOrder, randomIp, seed, settle, sixPack, startOrder, type Started } from '../helpers/shop';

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

const ebookItem = () => ({ variantId: seed().ebook.variantId, qty: 1 });
const card = (page: Page, title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const timeline = (page: Page) => card(page, 'Historial').locator('ol.timeline > li');
const statusBadge = (page: Page) => page.locator('.head .badge').first();
// El aviso verde de arriba dice qué pasó (antes era un "Listo." para todo).
const done = (page: Page) => page.locator('main > .alert-ok');
const failed = (page: Page) => page.locator('main > .alert-bad');
const reviewBox = (page: Page) => page.locator('section.review');
const orderLink = (page: Page, o: Pick<Started, 'number'>) => page.getByRole('link', { name: o.number, exact: true });
const openOrder = async (page: Page, o: Pick<Started, 'id' | 'number'>) => {
  await page.goto(`/admin/pedidos/${o.id}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(o.number);
};
const hop = (request: APIRequestContext, link: string) => request.get(link, { maxRedirects: 0, headers: { 'x-forwarded-for': randomIp() } });
const downloadLink = (text: string) => linksIn(text).find((l) => l.startsWith(`${API_ORIGIN}/d/`))!;

// Un pedido que queda en "requiere atención": Mercado Pago reporta un monto distinto.
async function attentionOrder(request: APIRequestContext, body: Parameters<typeof startOrder>[1]) {
  const order = await startOrder(request, body);
  await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '1000' });
  expect((await mocks.webhook(order.mpOrderId)).status).toBe(200);
  expect((await db.order(order.id)).status).toBe('attention');
  return order;
}

test.describe('lista de pedidos', () => {
  test('vistas rápidas: cada pedido aparece donde corresponde y las cuentas coinciden con la base', async ({ page, request }) => {
    const paid = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], delivery: delivery('Circasia'), customer: customer('vista-pagado') });
    const digital = await paidOrder(request, { items: [ebookItem()], customer: customer('vista-digital') });
    const open = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('vista-abierto') });
    const rejected = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('vista-rechazado') });
    await settle(rejected, 'rejected');
    const review = await attentionOrder(request, { items: [ebookItem()], customer: customer('vista-revision') });
    const all = [paid, digital, open, rejected, review];

    const expectOnly = async (view: string, visible: Started[]) => {
      await page.goto(`/admin/pedidos${view ? `?vista=${view}` : ''}`);
      for (const o of all) await expect(orderLink(page, o), `${o.customer.email} en "${view || 'por defecto'}"`).toHaveCount(visible.includes(o) ? 1 : 0);
    };
    // Sin elegir vista se abre "Por despachar".
    await expectOnly('', [paid]);
    await expect(page.getByRole('navigation', { name: 'Vistas' }).getByRole('link', { name: /Por despachar/ })).toHaveAttribute('aria-current', 'page');
    await expectOnly('activos', [paid]);
    await expectOnly('pagados', [paid, digital]);
    await expectOnly('abiertos', [open]);
    await expectOnly('atencion', [review]);
    await expectOnly('todos', all);
    await expectOnly('no-existe', [paid]);

    // En "Todos", cada fila dice cliente, destino, total, pago y entrega.
    await page.goto('/admin/pedidos?vista=todos');
    const row = (o: Started) => page.locator('tr.link-row').filter({ has: orderLink(page, o) });
    await expect(row(paid)).toContainText(paid.customer.name);
    await expect(row(paid)).toContainText('Circasia');
    await expect(row(paid)).toContainText(formatCOP(lata('detox').price + DELIVERY_FEE));
    await expect(row(paid).locator('.badge')).toHaveText('Pagado');
    await expect(row(paid)).toContainText('Por preparar');
    await expect(row(digital)).toContainText('Solo digital');
    await expect(row(digital)).toContainText(formatCOP(EBOOK_PRICE));
    await expect(row(digital)).toContainText('Digital');
    await expect(row(open).locator('.badge')).toHaveText('Esperando pago');
    await expect(row(rejected).locator('.badge')).toHaveText('Rechazado');
    await expect(row(rejected)).toContainText('Entrega cancelada');
    await expect(row(review).locator('.badge')).toHaveText('Requiere atención');

    // Las cuentas de las pestañas son las de la base.
    const [counts] = await sql<{ activos: number; atencion: number; pagados: number; abiertos: number }[]>`
      select count(*) filter (where status = 'paid' and fulfillment in ('pending', 'preparing', 'dispatched'))::int as activos,
             count(*) filter (where status = 'attention')::int as atencion,
             count(*) filter (where status = 'paid')::int as pagados,
             count(*) filter (where status in ('pending', 'processing'))::int as abiertos from "order"`;
    const tabs = page.getByRole('navigation', { name: 'Vistas' });
    await expect(tabs.getByRole('link', { name: /^Por despachar/ }).locator('.count')).toHaveText(String(counts.activos));
    await expect(tabs.getByRole('link', { name: /^Requieren atención/ }).locator('.count')).toHaveText(String(counts.atencion));
    await expect(tabs.getByRole('link', { name: /^Pagados/ }).locator('.count')).toHaveText(String(counts.pagados));
    await expect(tabs.getByRole('link', { name: /^Sin pagar/ }).locator('.count')).toHaveText(String(counts.abiertos));
    await expect(tabs.getByRole('link', { name: /^Todos/ }).locator('.count')).toHaveCount(0);

    // Clic en la fila → detalle.
    await orderLink(page, paid).click();
    await expect(page).toHaveURL(new RegExp(`/admin/pedidos/${paid.id}$`));

    // El de revisión se resuelve para no dejar avisos encendidos.
    const api = await ownerApi();
    await callAction(api, 'orders.refund', { orderId: review.id });
    await api.dispose();
  });

  test('búsqueda por número, nombre, correo y teléfono', async ({ page, request }) => {
    const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const who = { name: `Zulema Buscada ${tag}`, email: `zulema.${tag}@clientes.test`, phone: `311 ${String(Date.now()).slice(-7, -4)} ${String(Date.now()).slice(-4)}` };
    const mine = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: who });
    const other = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('otro') });

    const search = async (q: string, view = 'todos') => {
      await page.goto(`/admin/pedidos?vista=${view}`);
      await page.getByRole('searchbox', { name: 'Buscar pedidos' }).fill(q);
      await page.getByRole('searchbox', { name: 'Buscar pedidos' }).press('Enter');
      await expect(page).toHaveURL(/[?&]q=/);
      expect(new URL(page.url()).searchParams.get('vista')).toBe(view);
    };
    const expectFound = async (q: string) => {
      await search(q);
      await expect(orderLink(page, mine), `buscar "${q}"`).toHaveCount(1);
      await expect(orderLink(page, other), `buscar "${q}"`).toHaveCount(0);
      await expect(page.getByRole('searchbox', { name: 'Buscar pedidos' })).toHaveValue(q);
    };
    await expectFound(mine.number);
    await expectFound(mine.number.toLowerCase());
    await expectFound(`zulema buscada ${tag}`.toUpperCase());
    await expectFound(`buscada ${tag}`);
    await expectFound(who.email);
    await expectFound(who.phone.slice(4));

    // Auditoría del 15 dic 2026 (P6): la búsqueda mira en todos los pedidos aunque se haga desde otra pestaña
    // (este pedido está sin pagar y se busca desde "Pagados" y desde "Por despachar").
    for (const view of ['pagados', 'activos']) {
      await search(who.email, view);
      await expect(orderLink(page, mine), `desde la pestaña ${view}`).toHaveCount(1);
      await expect(page.getByRole('status').filter({ hasText: 'Buscando' })).toContainText(`Buscando “${who.email}” en todos los pedidos.`);
      // Ninguna pestaña queda marcada: lo que se ve no es esa vista.
      await expect(page.getByRole('navigation', { name: 'Vistas' }).locator('[aria-current=page]')).toHaveCount(0);
    }
    // "Quitar la búsqueda" vuelve a la pestaña en la que estaba.
    await page.getByRole('link', { name: 'Quitar la búsqueda' }).click();
    await expect(page).toHaveURL(/\/admin\/pedidos\?vista=activos$/);
    await expect(page.getByRole('searchbox', { name: 'Buscar pedidos' })).toHaveValue('');
    // Las pestañas no arrastran lo buscado.
    await search(who.email, 'pagados');
    await page.getByRole('navigation', { name: 'Vistas' }).getByRole('link', { name: /^Sin pagar/ }).click();
    expect(new URL(page.url()).searchParams.get('q')).toBeNull();
    await expect(orderLink(page, mine)).toHaveCount(1);

    // Texto raro: no rompe ni devuelve de más, y dice que no encontró eso.
    for (const q of [`' or 1=1 --`, `<script>alert(1)</script>`, `zzz-nadie-${tag}`]) {
      await search(q);
      await expect(page.getByText(`No encontramos “${q}”.`), q).toBeVisible();
      await expect(page.locator('tr.link-row'), q).toHaveCount(0);
    }
  });

  // Auditoría del 15 dic 2026 (P6): "3111234567" no encontraba "311 123 4567", "maria" no encontraba "María"
  // y "bld 1004" (con espacio) no encontraba el pedido BLD-1004.
  test('la búsqueda no depende de espacios, guiones, +57, tildes ni mayúsculas', async ({ page, request }) => {
    const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    const digits = `31${String(Date.now()).slice(-8)}`;
    const spaced = `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
    const who = { name: `María José Ñáñez Pérez ${tag}`, email: `mariajose.${tag}@clientes.test`, phone: spaced };
    const mine = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: who });
    const other = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('otra-persona') });
    const n = mine.number.replace('BLD-', '');

    const queries = [
      digits, spaced, `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`, `+57 ${spaced}`, `+57${digits}`, `57${digits}`, digits.slice(3),
      `maria jose nanez perez ${tag}`, `MARIA JOSE ÑAÑEZ PEREZ ${tag}`, `María José Ñáñez Pérez ${tag}`, `perez ${tag}`, `  nanez   perez ${tag}  `,
      n, `BLD-${n}`, `bld-${n}`, `bld ${n}`, `BLD${n}`, `#${n}`, ` ${n} `,
    ];
    for (const q of queries) {
      await page.goto(`/admin/pedidos?vista=activos&q=${encodeURIComponent(q)}`);
      await expect(orderLink(page, mine), `buscar "${q}"`).toHaveCount(1);
      await expect(orderLink(page, other), `buscar "${q}"`).toHaveCount(0);
    }
    // Un teléfono parecido de otra persona no aparece, y uno que nadie tiene dice que no lo encontró.
    await page.goto(`/admin/pedidos?q=${encodeURIComponent('399 999 9999')}`);
    await expect(page.getByText('No encontramos “399 999 9999”.')).toBeVisible();
    await expect(page.getByText('Prueba con el número del pedido')).toBeVisible();
  });

  test('paginación: 50 por página y "Ver anteriores"', async ({ page }) => {
    const marker = `Paginado ${Date.now().toString(36)}`;
    const total = 53;
    try {
      // Pedidos de relleno (cancelados, sin stock ni pago) con un nombre que solo existe en esta prueba.
      await sql`
        insert into "order" (public_token_hash, status, fulfillment, subtotal, delivery_fee, total, customer_name, email, phone, has_physical, has_digital, consent_at)
        select md5(random()::text), 'canceled', 'not_required', 1000 * n, 0, 1000 * n, ${marker} || ' ' || n, 'relleno@clientes.test', '300 000 0000', false, true, now()
        from generate_series(1, ${total}) as n`;
      await page.goto(`/admin/pedidos?vista=todos&q=${encodeURIComponent(marker)}`);
      const rows = page.locator('tr.link-row');
      await expect(rows).toHaveCount(50);
      // Del más nuevo al más viejo.
      await expect(rows.first()).toContainText(`${marker} ${total}`);
      await expect(rows.last()).toContainText(`${marker} 4`);
      const numbers = (await page.locator('a.order-no').allTextContents()).map((t) => Number(t.replace('BLD-', '')));
      expect(numbers).toEqual([...numbers].sort((a, b) => b - a));

      await page.getByRole('link', { name: 'Ver anteriores' }).click();
      await expect(rows).toHaveCount(3);
      await expect(rows.first()).toContainText(`${marker} 3`);
      await expect(rows.last()).toContainText(`${marker} 1`);
      await expect(page.getByRole('link', { name: 'Ver anteriores' })).toHaveCount(0);
      const url = new URL(page.url());
      expect(url.searchParams.get('vista')).toBe('todos');
      expect(url.searchParams.get('q')).toBe(marker);
      expect(Number(url.searchParams.get('antes'))).toBe(numbers[49]);
    } finally {
      await sql`delete from "order" where customer_name like ${marker + '%'}`;
    }
  });
});

test.describe('detalle del pedido', () => {
  test('muestra productos, totales, cliente, pago, historial y correos', async ({ page, request }) => {
    const pack = sixPack();
    const who = { ...customer('detalle'), phone: '300 123 4567' };
    const order = await paidOrder(request, {
      items: [{ variantId: lata('detox').id, qty: 2 }, { variantId: litro('sunset').id, qty: 1 }, ebookItem()],
      bundles: [{ bundleId: pack.id, picks: [{ variantId: lata('detox').id, qty: 3 }, { variantId: lata('pink-cloud').id, qty: 3 }] }],
      customer: who,
      delivery: { city: 'Calarcá', address: 'Carrera 25 # 40-12, casa 3', notes: 'Timbre dañado, llamar' },
    });
    const subtotal = 2 * lata('detox').price + litro('sunset').price + EBOOK_PRICE + pack.price;
    const row = await db.order(order.id);
    expect(row).toMatchObject({ subtotal, delivery_fee: DELIVERY_FEE, total: subtotal + DELIVERY_FEE });

    await openOrder(page, order);
    await expect(statusBadge(page)).toHaveText('Pagado');
    await expect(page.locator('.head .badge').nth(1)).toHaveText('Por preparar');

    const items = card(page, 'Productos').locator('tr');
    const line = (text: string) => items.filter({ hasText: text });
    await expect(line('2 × Detox')).toContainText('Lata 330 ml');
    await expect(line('2 × Detox').locator('td.end')).toHaveText(formatCOP(2 * lata('detox').price));
    await expect(line('1 × Sunset')).toContainText('1 litro');
    await expect(line('1 × Sunset').locator('td.end')).toHaveText(formatCOP(litro('sunset').price));
    await expect(line(`1 × ${pack.name}`)).toContainText('3 × Detox, 3 × Pink Cloud');
    await expect(line(`1 × ${pack.name}`).locator('td.end')).toHaveText(formatCOP(pack.price));
    await expect(line(`1 × ${seed().ebook.name}`).locator('.badge')).toHaveText('E-book');
    await expect(line(`1 × ${seed().ebook.name}`).locator('td.end')).toHaveText(formatCOP(EBOOK_PRICE));
    await expect(line('Domicilio · Calarcá').locator('td.end')).toHaveText(formatCOP(DELIVERY_FEE));
    await expect(items.filter({ hasText: /^Total/ }).locator('td.end')).toHaveText(formatCOP(subtotal + DELIVERY_FEE));
    await expect(items).toHaveCount(6);

    const client = card(page, 'Cliente');
    await expect(client).toContainText(who.name);
    await expect(client.getByRole('link', { name: who.email })).toHaveAttribute('href', `mailto:${who.email}`);
    // WhatsApp y la llamada son botones, y WhatsApp abre con el mensaje ya escrito según el estado del pedido.
    const whatsapp = new URL((await client.getByRole('link', { name: 'WhatsApp', exact: true }).getAttribute('href'))!);
    expect(whatsapp.origin + whatsapp.pathname).toBe('https://wa.me/573001234567');
    expect(whatsapp.searchParams.get('text')).toBe(`Hola Cliente, te escribimos de Blend por tu pedido ${order.number}. Ya lo estamos preparando. ¿A qué hora te queda bien recibirlo?`);
    await expect(client.getByRole('link', { name: 'Llamar', exact: true })).toHaveAttribute('href', 'tel:+573001234567');
    await expect(client).toContainText('Carrera 25 # 40-12, casa 3');
    await expect(client).toContainText('Calarcá, Quindío');
    await expect(client).toContainText('Timbre dañado, llamar');

    const payment = card(page, 'Pago');
    await expect(payment).toContainText(order.mpOrderId);
    // El estado va en palabras; el código de Mercado Pago queda en un detalle para soporte.
    await expect(payment).toContainText('Pago acreditado');
    await expect(payment.locator('details')).toContainText('Estado técnico: processed / accredited');
    // Ya cobrado: no se ofrece cancelar, solo reembolsar (P1).
    await expect(payment).toContainText('Este pedido ya fue cobrado.');
    await expect(payment).toContainText(/Pagado \d/);
    await expect(payment.getByRole('button', { name: 'Reembolsar total' })).toBeVisible();
    await expect(payment.getByRole('button', { name: 'Cancelar pedido' })).toHaveCount(0);

    // Historial: lo más reciente arriba.
    await expect(timeline(page)).toHaveCount(2);
    await expect(timeline(page).nth(0)).toContainText('Pago aprobado en Mercado Pago');
    await expect(timeline(page).nth(0)).not.toContainText('processed');
    await expect(timeline(page).nth(1)).toContainText(`El cliente empezó el pedido por ${formatCOP(subtotal + DELIVERY_FEE)}. Todavía no ha pagado.`);

    await expect(card(page, 'E-books')).toContainText('0 de 5 descargas · vence');
    const mails = card(page, 'Correos').locator('li');
    await expect(mails).toHaveCount(2);
    await expect(mails.filter({ hasText: `Blend: tu pedido ${order.number} está confirmado` })).toContainText(who.email);
    await expect(mails.filter({ hasText: `Blend: tu pedido ${order.number} está confirmado` }).locator('.badge')).toHaveText('Enviado');
    await expect(mails.filter({ hasText: `Nuevo pedido ${order.number}` })).toContainText(TEAM_EMAIL);

    await page.getByRole('link', { name: '← Pedidos' }).click();
    await expect(page).toHaveURL(/\/admin\/pedidos$/);
  });

  test('un pedido sin pagar no ofrece entrega, reembolso ni reenvío de e-books', async ({ page, request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }, ebookItem()] });
    await openOrder(page, order);
    await expect(statusBadge(page)).toHaveText('Esperando pago');
    // Sin pagar no se muestra "Por preparar" (invitaba a alistar algo que no está confirmado) y el estado se explica.
    await expect(page.locator('.head .badge')).toHaveCount(1);
    await expect(page.locator('.head')).toContainText('El cliente todavía no ha pagado.');
    await expect(card(page, 'Entrega')).toHaveCount(0);
    await expect(card(page, 'E-books')).toContainText('Los enlaces se crean cuando se confirma el pago.');
    await expect(page.getByRole('button', { name: /Reenviar enlaces/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reembolsar total' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Cancelar pedido' })).toBeVisible();
    await expect(card(page, 'Correos')).toHaveCount(0);
  });

  test('un pedido que no existe responde 404', async ({ page }) => {
    const res = await page.goto('/admin/pedidos/11111111-2222-4333-8444-555555555555');
    expect(res!.status()).toBe(404);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (menor). Un id que no es un UUID hace fallar la consulta ("invalid input syntax for type uuid")
  // y el panel responde 500 en vez de 404: backend/src/pages/admin/pedidos/[id].astro (findFirst con
  // Astro.params.id sin validar). Pasa igual en /admin/productos/<id> y /admin/productos/combos/<id>.
  test('una dirección de pedido, producto o combo mal escrita responde 404, no un error del servidor', async ({ page }) => {
    for (const path of ['/admin/pedidos/abc', '/admin/productos/abc', '/admin/productos/combos/abc']) {
      const res = await page.request.get(path);
      expect.soft(res.status(), path).toBe(404);
    }
  });
});

test.describe('entrega', () => {
  test('cambiar el estado: preparando, en camino y entregado', async ({ page, request }) => {
    const me = await ownerRow();
    const order = await paidOrder(request, { items: [{ variantId: lata('pink-cloud').id, qty: 1 }] });
    const mark = await auditMark();
    await openOrder(page, order);
    // Un solo botón con el paso siguiente (P28), y el avance marcado en la lista de pasos.
    const steps = card(page, 'Entrega');
    const current = steps.locator('ol.progress li[aria-current=step]');
    await expect(current).toHaveText('Por preparar');
    await expect(steps.getByRole('button')).toHaveText(['Empezar a preparar']);

    const flow = [['Empezar a preparar', 'Preparando', 'preparing'], ['Marcar en camino', 'En camino', 'dispatched'], ['Marcar entregado', 'Entregado', 'delivered']] as const;
    for (const [button, label, value] of flow) {
      await steps.getByRole('button', { name: button, exact: true }).click();
      await expect(done(page)).toHaveText(`${order.number} pasó a «${label}».`);
      await expect(page.locator('.head .badge').nth(1)).toHaveText(label);
      await expect(current).toHaveText(label);
      await expect(timeline(page).first()).toContainText(label);
      await expect(timeline(page).first()).toContainText(OWNER.name);
      expect((await db.order(order.id)).fulfillment).toBe(value);
    }
    // Entregado: no queda paso siguiente.
    await expect(steps.getByRole('button', { name: /^(Empezar|Marcar)/ })).toHaveCount(0);
    // El cliente lo ve en la página de su pedido.
    expect((await (await publicOrder(request, order.id, order.token)).json()).fulfillment).toBe('delivered');
    expect((await db.events(order.id)).filter((e) => e.type === 'fulfillment').map((e) => [e.message, e.user_id])).toEqual(flow.map(([, label]) => [label, me.id]));
    const audit = await auditSince(mark, 'order.fulfillment');
    expect(audit.map((a) => [a.entity_id, a.user_id, a.before.fulfillment, a.after.fulfillment])).toEqual([
      [order.id, me.id, 'pending', 'preparing'],
      [order.id, me.id, 'preparing', 'dispatched'],
      [order.id, me.id, 'dispatched', 'delivered'],
    ]);

    // Devolverse un paso pide confirmación; si se dice que no, no pasa nada.
    const back = steps.getByRole('button', { name: 'Me equivoqué: volver a «En camino»' });
    const asked: string[] = [];
    page.once('dialog', (d) => {
      asked.push(d.message());
      void d.dismiss();
    });
    await back.click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toBe('¿Devolver el pedido a «En camino»? Úsalo solo si lo marcaste por error.');
    expect((await db.order(order.id)).fulfillment).toBe('delivered');
    page.once('dialog', (d) => void d.accept());
    await back.click();
    await expect(done(page)).toHaveText(`${order.number} volvió a «En camino».`);
    await expect(current).toHaveText('En camino');
    await expect(timeline(page).first()).toContainText('Se devolvió a «En camino» (estaba en «Entregado»)');
    // Repetir el mismo estado no llena el historial.
    const api = await ownerApi();
    const events = (await db.events(order.id)).length;
    expect((await callAction(api, 'orders.setFulfillment', { orderId: order.id, fulfillment: 'dispatched' })).ok()).toBe(true);
    expect((await db.events(order.id)).length).toBe(events);
    await api.dispose();
    await steps.getByRole('button', { name: 'Marcar entregado', exact: true }).click();
    await expect(current).toHaveText('Entregado');

    // Entregado ya no está por despachar, pero sigue en "Pagados".
    await page.goto('/admin/pedidos');
    await expect(orderLink(page, order)).toHaveCount(0);
    await page.goto('/admin/pedidos?vista=pagados');
    await expect(page.locator('tr.link-row').filter({ has: orderLink(page, order) })).toContainText('Entregado');
  });

  test('solo se despachan pedidos pagados y con productos físicos', async ({ request }) => {
    const unpaid = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const digital = await paidOrder(request, { items: [ebookItem()] });
    const paid = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const api = await ownerApi();
    const call = async (orderId: string, fulfillment: string) => actionError(await callAction(api, 'orders.setFulfillment', { orderId, fulfillment }));

    expect(await call(unpaid.id, 'preparing')).toMatchObject({ status: 400, message: 'Solo se despachan pedidos pagados.' });
    expect(await call(digital.id, 'preparing')).toMatchObject({ status: 400, message: 'Este pedido no tiene entrega física.' });
    expect(await call(paid.id, 'not_required')).toMatchObject({ status: 400 });
    expect(await call(paid.id, 'volando')).toMatchObject({ status: 400 });
    expect(await call('11111111-2222-4333-8444-555555555555', 'preparing')).toMatchObject({ status: 404, message: 'El pedido no existe.' });
    expect(await call('abc', 'preparing')).toMatchObject({ status: 400 });
    await api.dispose();

    expect((await db.order(unpaid.id)).fulfillment).toBe('pending');
    expect((await db.order(digital.id)).fulfillment).toBe('not_required');
    expect((await db.order(paid.id)).fulfillment).toBe('pending');
    await sql`update "order" set fulfillment = 'delivered' where id = ${paid.id}`;
  });
});

test.describe('notas internas', () => {
  test('una nota queda en el historial con quien la escribió, y el HTML se muestra como texto', async ({ page, request }) => {
    const me = await ownerRow();
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    await openOrder(page, order);
    let alerted = false;
    page.on('dialog', (d) => {
      alerted = true;
      void d.dismiss();
    });

    await page.getByRole('textbox', { name: 'Nota interna' }).fill('Llamé al cliente: prefiere entrega en la tarde');
    await card(page, 'Historial').getByRole('button', { name: 'Agregar' }).click();
    await expect(done(page)).toHaveText('Nota agregada al historial.');
    await expect(timeline(page).first()).toContainText('Llamé al cliente: prefiere entrega en la tarde');
    await expect(timeline(page).first()).toContainText(OWNER.name);
    await expect(timeline(page).first()).toHaveClass(/is-note/);

    const html = '<img src=x onerror="alert(1)"><b>negrita</b>';
    await page.getByRole('textbox', { name: 'Nota interna' }).fill(html);
    await card(page, 'Historial').getByRole('button', { name: 'Agregar' }).click();
    await expect(timeline(page).first()).toContainText(html);
    await expect(timeline(page).first().locator('img, b')).toHaveCount(0);
    expect(alerted).toBe(false);

    const notes = (await db.events(order.id)).filter((e) => e.type === 'note');
    expect(notes.map((n) => [n.message, n.user_id])).toEqual([['Llamé al cliente: prefiere entrega en la tarde', me.id], [html, me.id]]);
    // No cambia el pedido ni le llega nada al cliente.
    expect(await db.order(order.id)).toMatchObject({ status: 'pending', stock_state: 'reserved' });
    expect(await db.emails(order.id)).toHaveLength(0);

    // Vacía, de solo espacios o larguísima: no se guarda.
    const api = await ownerApi();
    for (const note of ['', '   ', 'x'.repeat(1001)]) expect((await callAction(api, 'orders.addNote', { orderId: order.id, note })).status()).toBe(400);
    expect((await callAction(api, 'orders.addNote', { orderId: '11111111-2222-4333-8444-555555555555', note: 'hola' })).status()).toBe(404);
    await api.dispose();
    expect((await db.events(order.id)).filter((e) => e.type === 'note')).toHaveLength(2);
  });
});

test.describe('cancelar', () => {
  test('cancelar un pedido pendiente devuelve el stock y anula el cobro en Mercado Pago', async ({ page, request }) => {
    const me = await ownerRow();
    const v = litro('pink-cloud');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 3 }] });
    expect(await db.stock(v.id)).toBe(before - 3);
    const mark = await auditMark();
    await openOrder(page, order);

    // Pide confirmación; si se dice que no, no pasa nada.
    const messages: string[] = [];
    page.once('dialog', (d) => {
      messages.push(d.message());
      void d.dismiss();
    });
    await page.getByRole('button', { name: 'Cancelar pedido' }).click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toBe('¿Cancelar este pedido? Se anula el cobro pendiente y las unidades apartadas vuelven al inventario.');
    expect((await db.order(order.id)).status).toBe('pending');
    expect(await db.stock(v.id)).toBe(before - 3);

    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: 'Cancelar pedido' }).click();
    await expect(done(page)).toHaveText(`Pedido ${order.number} cancelado. Las unidades que tenía apartadas volvieron al inventario.`);
    await expect(statusBadge(page)).toHaveText('Cancelado');
    await expect(page.locator('.head .badge').nth(1)).toHaveText('Entrega cancelada');
    await expect(timeline(page).first()).toContainText(`Cancelado desde el panel por ${OWNER.name}`);
    await expect(page.getByRole('button', { name: 'Cancelar pedido' })).toHaveCount(0);

    expect(await db.order(order.id)).toMatchObject({ status: 'canceled', stock_state: 'released', fulfillment: 'canceled', paid_at: null });
    expect(await db.stock(v.id)).toBe(before);
    expect((await db.movements(v.id, order.id)).map((m) => [m.delta, m.reason])).toEqual([[-3, 'reserve'], [3, 'release']]);
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('canceled');
    const events = await db.events(order.id);
    expect(events[events.length - 1]).toMatchObject({ type: 'canceled', user_id: me.id });
    expect((await auditSince(mark, 'order.cancel')).map((a) => [a.entity_id, a.user_id])).toEqual([[order.id, me.id]]);
    expect(await db.emails(order.id)).toHaveLength(0);

    // Si el comprador intenta pagar después, Mercado Pago ya no lo deja y el pedido sigue cancelado.
    await mocks.webhook(order.mpOrderId);
    expect((await db.order(order.id)).status).toBe('canceled');
    expect((await (await publicOrder(request, order.id, order.token)).json()).status).toBe('canceled');
  });

  test('un pago en proceso (PSE) también se puede cancelar', async ({ request }) => {
    const v = lata('latte-ice');
    const before = await db.stock(v.id);
    const order = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
    await settle(order, 'pending');
    expect((await db.order(order.id)).status).toBe('processing');
    const api = await ownerApi();
    expect((await callAction(api, 'orders.cancel', { orderId: order.id })).ok()).toBe(true);
    await api.dispose();
    expect(await db.order(order.id)).toMatchObject({ status: 'canceled', stock_state: 'released' });
    expect(await db.stock(v.id)).toBe(before);
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('canceled');
  });

  test('un pedido pagado o ya cerrado no se cancela', async ({ request }) => {
    const v = lata('sunset');
    const paid = await paidOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    const closed = await startOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    const stock = await db.stock(v.id);
    const api = await ownerApi();
    expect(await actionError(await callAction(api, 'orders.cancel', { orderId: paid.id }))).toMatchObject({ status: 400, message: 'Este pedido ya fue cobrado: no se cancela, se reembolsa.' });
    expect((await callAction(api, 'orders.cancel', { orderId: closed.id })).ok()).toBe(true);
    expect(await actionError(await callAction(api, 'orders.cancel', { orderId: closed.id }))).toMatchObject({ status: 400, message: 'Este pedido ya está cerrado.' });
    await api.dispose();
    expect(await db.order(paid.id)).toMatchObject({ status: 'paid', stock_state: 'sold' });
    expect((await mocks.mpOrder(paid.mpOrderId)).status).toBe('processed');
    // Cancelar dos veces no devuelve el stock dos veces.
    expect(await db.stock(v.id)).toBe(stock + 1);
    expect((await db.movements(v.id, closed.id)).map((m) => m.reason)).toEqual(['reserve', 'release']);
    await sql`update "order" set fulfillment = 'delivered' where id = ${paid.id}`;
  });
});

test.describe('reembolsar', () => {
  test('reembolso total con devolución al inventario: Mercado Pago, stock y descargas', async ({ page, request }) => {
    const me = await ownerRow();
    const v = lata('detox');
    const who = customer('reembolso');
    const order = await paidOrder(request, { items: [{ variantId: v.id, qty: 2 }, ebookItem()], customer: who });
    const total = 2 * v.price + EBOOK_PRICE + DELIVERY_FEE;
    const link = downloadLink((await waitForEmail({ to: who.email, subject: order.number })).text);
    expect((await hop(request, link)).status()).toBe(302);
    const stock = await db.stock(v.id);
    const mark = await auditMark();

    await openOrder(page, order);
    const payment = card(page, 'Pago');
    await payment.getByRole('checkbox', { name: 'Devolver las unidades al inventario' }).check();
    const messages: string[] = [];
    page.once('dialog', (d) => {
      messages.push(d.message());
      void d.accept();
    });
    await payment.getByRole('button', { name: 'Reembolsar total' }).click();
    await expect(done(page)).toContainText(`Se pidió a Mercado Pago devolver ${formatCOP(total)} a ${who.name}.`);
    await expect(done(page)).toContainText('Las unidades volvieron al inventario.');
    // No hay correo automático de reembolso: el panel lo recuerda.
    await expect(done(page)).toContainText('El cliente no recibe un aviso automático: cuéntale por WhatsApp.');
    expect(messages[0].replace(/\s/g, ' ')).toBe(`¿Reembolsar ${formatCOP(total)} a ${who.name}? No se puede deshacer.`.replace(/\s/g, ' '));
    await expect(statusBadge(page)).toHaveText('Reembolsado');
    await expect(page.locator('.head .badge').nth(1)).toHaveText('Entrega cancelada');
    await expect(timeline(page).first()).toContainText(`Reembolso total solicitado por ${OWNER.name}`);
    await expect(payment).toContainText('Dinero devuelto');
    await expect(payment.locator('details')).toContainText('Estado técnico: refunded / refunded');
    await expect(payment.getByRole('button', { name: 'Reembolsar total' })).toHaveCount(0);
    await expect(card(page, 'E-books')).toContainText('Los enlaces se crean cuando se confirma el pago.');

    expect(await db.order(order.id)).toMatchObject({ status: 'refunded', fulfillment: 'canceled', stock_state: 'released', mp_status: 'refunded' });
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('refunded');
    const refundCalls = (await mocks.state()).calls.filter((c) => c.api === 'mp' && c.path === `/v1/orders/${order.mpOrderId}/refund`);
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]).toMatchObject({ method: 'POST', authorized: true, idempotencyKey: `refund-${order.mpOrderId}` });
    // Las 2 latas vuelven al inventario como devolución.
    expect(await db.stock(v.id)).toBe(stock + 2);
    const moves = await db.movements(v.id, order.id);
    expect(moves[moves.length - 1]).toMatchObject({ delta: 2, reason: 'return', note: `Reembolso ${order.number}` });
    // El e-book deja de poder descargarse.
    expect((await db.grants(order.id)).every((g) => g.revoked_at !== null)).toBe(true);
    const dead = await hop(request, link);
    expect(dead.status()).toBe(410);
    const audit = await auditSince(mark, 'order.refund');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entity_id: order.id, user_id: me.id, after: { total, restock: true } });
    const events = await db.events(order.id);
    expect(events[events.length - 1]).toMatchObject({ type: 'refunded', user_id: me.id });
    expect((await (await publicOrder(request, order.id, order.token)).json()).status).toBe('refunded');

    // Ya reembolsado: no se reembolsa ni se cancela otra vez.
    const api = await ownerApi();
    expect(await actionError(await callAction(api, 'orders.refund', { orderId: order.id, restock: 'on' }))).toMatchObject({ status: 400, message: 'Solo se reembolsan pedidos pagados con Mercado Pago.' });
    expect(await actionError(await callAction(api, 'orders.cancel', { orderId: order.id }))).toMatchObject({ status: 400 });
    await api.dispose();
    expect(await db.stock(v.id)).toBe(stock + 2);
  });

  test('sin marcar la devolución, el stock no se toca', async ({ page, request }) => {
    const v = litro('detox');
    const order = await paidOrder(request, { items: [{ variantId: v.id, qty: 1 }] });
    const stock = await db.stock(v.id);
    await openOrder(page, order);
    await expect(card(page, 'Pago').getByRole('checkbox', { name: 'Devolver las unidades al inventario' })).not.toBeChecked();
    page.once('dialog', (d) => void d.accept());
    await card(page, 'Pago').getByRole('button', { name: 'Reembolsar total' }).click();
    await expect(statusBadge(page)).toHaveText('Reembolsado');
    expect(await db.order(order.id)).toMatchObject({ status: 'refunded', stock_state: 'sold' });
    expect(await db.stock(v.id)).toBe(stock);
    expect((await db.movements(v.id, order.id)).map((m) => m.reason)).toEqual(['reserve']);
    // Se devuelve a mano el stock que la prueba gastó.
    await db.setStock(v.id, stock + 1);
  });

  test('un pedido ya entregado se puede reembolsar y sigue figurando como entregado', async ({ request }) => {
    const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const api = await ownerApi();
    expect((await callAction(api, 'orders.setFulfillment', { orderId: order.id, fulfillment: 'delivered' })).ok()).toBe(true);
    expect((await callAction(api, 'orders.refund', { orderId: order.id, restock: 'on' })).ok()).toBe(true);
    await api.dispose();
    expect(await db.order(order.id)).toMatchObject({ status: 'refunded', fulfillment: 'delivered', stock_state: 'released' });
  });

  test('si Mercado Pago rechaza el reembolso, el pedido sigue pagado y se avisa', async ({ page, request }) => {
    const who = customer('reembolso-falla');
    const order = await paidOrder(request, { items: [ebookItem()], customer: who });
    const link = downloadLink((await waitForEmail({ to: who.email, subject: order.number })).text);
    await openOrder(page, order);
    await mocks.failMp(500, 1);
    try {
      page.once('dialog', (d) => void d.accept());
      await card(page, 'Pago').getByRole('button', { name: 'Reembolsar total' }).click();
      await expect(failed(page)).toHaveText('Mercado Pago no aceptó el reembolso (código 500): el pedido sigue igual. Inténtalo de nuevo en unos minutos; si sigue fallando, hazlo desde la cuenta de Mercado Pago.');
    } finally {
      await mocks.failMp(0, 0);
    }
    await expect(statusBadge(page)).toHaveText('Pagado');
    expect((await db.order(order.id)).status).toBe('paid');
    expect((await mocks.mpOrder(order.mpOrderId)).status).toBe('processed');
    expect((await db.grants(order.id)).filter((g) => !g.revoked_at)).toHaveLength(1);
    expect((await hop(request, link)).status()).toBe(302);
    expect(await sql`select 1 from audit_log where action = 'order.refund' and entity_id = ${order.id}`).toHaveLength(0);

    // Un pedido con una orden que Mercado Pago no deja reembolsar (ya cancelada allá) tampoco cambia.
    await mocks.setMpOrder(order.mpOrderId, { status: 'canceled' });
    const api = await ownerApi();
    expect(await actionError(await callAction(api, 'orders.refund', { orderId: order.id }))).toMatchObject({ status: 502 });
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed' });
    expect((await callAction(api, 'orders.refund', { orderId: order.id })).ok()).toBe(true);
    await api.dispose();
    expect((await db.order(order.id)).status).toBe('refunded');
  });
});

test.describe('e-books', () => {
  test('reenviar enlaces: llega un correo nuevo y los enlaces anteriores dejan de servir', async ({ page, request }) => {
    const me = await ownerRow();
    const who = customer('reenvio');
    const order = await paidOrder(request, { items: [ebookItem()], customer: who });
    const first = downloadLink((await waitForEmail({ to: who.email, subject: order.number })).text);
    expect((await hop(request, first)).status()).toBe(302);
    const sent = printedEmails().length;
    const mark = await auditMark();

    await openOrder(page, order);
    await expect(statusBadge(page)).toHaveText('Pagado');
    await expect(card(page, 'E-books')).toContainText('1 de 5 descargas');
    await page.getByRole('button', { name: 'Reenviar enlaces (anula los anteriores)' }).click();
    await expect(done(page)).toHaveText(`Enlaces nuevos enviados a ${who.email}. Los anteriores ya no funcionan.`);
    await expect(timeline(page).first()).toContainText('Enlaces de descarga reenviados');
    await expect(timeline(page).first()).toContainText(OWNER.name);
    // Solo queda vivo el enlace nuevo, sin descargas.
    await expect(card(page, 'E-books').locator('li')).toHaveCount(1);
    await expect(card(page, 'E-books')).toContainText('0 de 5 descargas');
    await expect(card(page, 'Correos').locator('li').first()).toContainText(`Blend: nuevos enlaces de descarga, pedido ${order.number}`);

    const mail = await waitForEmail({ to: who.email, subject: 'nuevos enlaces de descarga', after: sent });
    expect(mail.subject).toBe(`Blend: nuevos enlaces de descarga, pedido ${order.number}`);
    const second = downloadLink(mail.text);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect((await hop(request, first)).status()).toBe(410);
    const ok = await hop(request, second);
    expect(ok.status()).toBe(302);
    const file = await request.get(ok.headers().location);
    expect(file.headers()['content-type']).toBe('application/pdf');
    expect((await file.body()).subarray(0, 5).toString()).toBe('%PDF-');

    const grants = await db.grants(order.id);
    expect(grants.map((g) => [g.revoked_at !== null, g.downloads])).toEqual([[true, 1], [false, 1]]);
    const emails = await db.emails(order.id);
    expect(emails[emails.length - 1]).toMatchObject({ kind: 'ebook_resend', to: who.email, status: 'sent' });
    // El cuerpo con el enlace no se queda guardado en la base.
    expect(emails[emails.length - 1].body).toContain('contenido omitido');
    const events = await db.events(order.id);
    expect(events[events.length - 1]).toMatchObject({ type: 'downloads', user_id: me.id });
    expect((await auditSince(mark, 'order.resend_downloads')).map((a) => [a.entity_id, a.user_id])).toEqual([[order.id, me.id]]);
  });

  test('solo se reenvían enlaces de pedidos pagados que tengan e-books', async ({ request }) => {
    const physical = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const unpaid = await startOrder(request, { items: [ebookItem()] });
    const api = await ownerApi();
    for (const o of [physical, unpaid]) {
      expect(await actionError(await callAction(api, 'orders.resendDownloads', { orderId: o.id }))).toMatchObject({ status: 400, message: 'Solo para pedidos pagados con e-books.' });
    }
    await api.dispose();
    expect(await db.grants(unpaid.id)).toHaveLength(0);
    expect((await db.emails(physical.id)).filter((e) => e.kind === 'ebook_resend')).toHaveLength(0);
    await sql`update "order" set fulfillment = 'delivered' where id = ${physical.id}`;
  });
});

test.describe('requiere atención y consulta a Mercado Pago', () => {
  test('pagado sin stock: pide revisión, no se cancela y se resuelve con un reembolso', async ({ page, request }) => {
    const v = litro('sunset');
    const original = await db.stock(v.id);
    await db.setStock(v.id, 2);
    try {
      const first = await startOrder(request, { items: [{ variantId: v.id, qty: 2 }], customer: customer('sin-stock') });
      await settle(first, 'rejected');
      const second = await paidOrder(request, { items: [{ variantId: v.id, qty: 2 }] });
      await settle(first, 'approved');
      expect(await db.order(first.id)).toMatchObject({ status: 'attention', stock_state: 'released' });

      await openOrder(page, first);
      await expect(statusBadge(page)).toHaveText('Requiere atención');
      // El motivo y qué hacer están en el recuadro, sin mandar a leer el historial (P2).
      const box = reviewBox(page);
      await expect(box.getByRole('heading')).toHaveText('Este pedido necesita que lo revises');
      await expect(box).toContainText(`ya pagó ${formatCOP(2 * v.price + DELIVERY_FEE)}`);
      await expect(box.locator('#review-reason')).toHaveText('El pago llegó tarde y ya no quedan unidades suficientes de Sunset (1 litro).');
      await expect(box).toContainText('Qué hacer: Si puedes completar el pedido, carga las unidades en Inventario y confírmalo. Si no, habla con el cliente y devuélvele el dinero.');
      await expect(box.getByRole('button')).toHaveText(['Ya repuse el producto: confirmar pedido', 'Reembolsar total']);
      await expect(timeline(page).first()).toContainText('El pago llegó tarde y ya no quedan unidades suficientes de Sunset (1 litro).');
      await expect(card(page, 'Entrega')).toHaveCount(0);
      // No dice "Por preparar": todavía no está confirmado.
      await expect(page.locator('.head .badge')).toHaveCount(1);
      await page.goto('/admin/pedidos?vista=atencion');
      await expect(orderLink(page, first)).toHaveCount(1);
      await orderLink(page, first).click();

      // Ya fue cobrado: "Cancelar pedido" no se ofrece (antes salía y respondía un error); se reembolsa (P1).
      await expect(page.getByRole('button', { name: 'Cancelar pedido' })).toHaveCount(0);
      await expect(card(page, 'Pago')).toContainText('Este pedido ya fue cobrado.');
      await expect(card(page, 'Pago')).toContainText('No se puede cancelar: para deshacerlo hay que devolverle el dinero al cliente.');
      const api = await ownerApi();
      expect(await actionError(await callAction(api, 'orders.cancel', { orderId: first.id }))).toMatchObject({ status: 400, message: 'Este pedido ya fue cobrado: no se cancela, se reembolsa.' });
      await api.dispose();
      expect((await db.order(first.id)).status).toBe('attention');
      expect((await mocks.mpOrder(first.mpOrderId)).status).toBe('processed');

      // Sin unidades todavía, confirmar no pasa: dice qué falta.
      await reviewBox(page).getByRole('button', { name: 'Ya repuse el producto: confirmar pedido' }).click();
      await expect(failed(page)).toHaveText('Todavía no hay unidades suficientes de Sunset (1 litro). Cárgalas en Inventario y vuelve a intentarlo, o reembolsa el pedido.');
      expect((await db.order(first.id)).status).toBe('attention');

      page.once('dialog', (d) => void d.accept());
      await reviewBox(page).getByRole('button', { name: 'Reembolsar total' }).click();
      await expect(statusBadge(page)).toHaveText('Reembolsado');
      await expect(reviewBox(page)).toHaveCount(0);
      expect((await mocks.mpOrder(first.mpOrderId)).status).toBe('refunded');
      expect(await db.stock(v.id)).toBe(0);
      // Al cliente no le llegó ningún correo; al equipo, el aviso de revisión.
      expect((await db.emails(first.id)).map((e) => [e.kind, e.to])).toEqual([['team_attention', TEAM_EMAIL]]);
      await sql`update "order" set fulfillment = 'delivered' where id = ${second.id}`;
    } finally {
      await db.setStock(v.id, original);
    }
  });

  // Auditoría del 15 dic 2026 (P2): la salida que faltaba. Antes solo se podía reembolsar aunque ya hubiera producto.
  test('pagado sin stock: cuando llegan las unidades, "Ya repuse el producto" confirma el pedido y le avisa al cliente', async ({ page, request }) => {
    const v = litro('pink-cloud');
    const original = await db.stock(v.id);
    await db.setStock(v.id, 3);
    try {
      const who = customer('repuesto');
      const first = await startOrder(request, { items: [{ variantId: v.id, qty: 3 }], customer: who });
      await settle(first, 'rejected');
      const second = await paidOrder(request, { items: [{ variantId: v.id, qty: 3 }] });
      await settle(first, 'approved');
      expect(await db.order(first.id)).toMatchObject({ status: 'attention', stock_state: 'released' });
      const mark = await auditMark();

      // Llega producto: se carga en Inventario y se confirma desde el pedido.
      await db.setStock(v.id, 5);
      await openOrder(page, first);
      await expect(reviewBox(page).locator('#review-reason')).toHaveText('Cuando llegó el pago no había unidades suficientes, pero ahora sí alcanzan: ya puedes confirmar el pedido.');
      await reviewBox(page).getByRole('button', { name: 'Ya repuse el producto: confirmar pedido' }).click();
      await expect(done(page)).toHaveText(`Pedido ${first.number} confirmado: quedó pagado y listo para preparar.`);
      await expect(statusBadge(page)).toHaveText('Pagado');
      await expect(page.locator('.head .badge').nth(1)).toHaveText('Por preparar');
      await expect(reviewBox(page)).toHaveCount(0);
      await expect(card(page, 'Entrega').getByRole('button', { name: 'Empezar a preparar' })).toBeVisible();

      // Las 3 unidades quedan vendidas y ahora sí salen los correos de un pedido confirmado.
      expect(await db.order(first.id)).toMatchObject({ status: 'paid', stock_state: 'sold', fulfillment: 'pending' });
      expect(await db.stock(v.id)).toBe(2);
      expect((await db.emails(first.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_attention', 'team_paid']);
      await waitForEmail({ to: who.email, subject: `Blend: tu pedido ${first.number} está confirmado` });
      expect((await auditSince(mark, 'order.confirm')).map((a) => [a.entity_id, a.user_id])).toEqual([[first.id, (await ownerRow()).id]]);
      await sql`update "order" set fulfillment = 'delivered' where id in ${sql([first.id, second.id])}`;
    } finally {
      await db.setStock(v.id, original);
    }
  });

  // Auditoría del 15 dic 2026 (P2): quien no puede reembolsar veía el botón y recibía un error.
  test('una cuenta de ayudante ve el pedido en revisión y a quién pedirle el reembolso, sin el botón', async ({ browser, request }) => {
    const helper = await createStaff('operador', { tag: 'revision' });
    const order = await attentionOrder(request, { items: [ebookItem()], customer: customer('revision-ayudante') });
    try {
      const page = await pageAs(browser, helper);
      await openOrder(page, order);
      const box = reviewBox(page);
      await expect(box.locator('#review-reason')).toContainText('Mercado Pago recibió');
      await expect(box.locator('#review-reason')).toContainText(`pero el pedido vale ${formatCOP(EBOOK_PRICE)}.`);
      await expect(box.getByRole('button')).toHaveText(['Volver a revisar el pago']);
      await expect(box).toContainText('Tu cuenta no puede hacer reembolsos. Si hay que devolver el dinero, pídeselo a quien tiene la cuenta principal.');
      await expect(page.getByRole('button', { name: 'Reembolsar total' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Cancelar pedido' })).toHaveCount(0);
      // "Volver a revisar" con el mismo problema lo explica otra vez, sin cambiar nada.
      await box.getByRole('button', { name: 'Volver a revisar el pago' }).click();
      await expect(failed(page)).toContainText('El pedido queda en revisión.');
      expect((await db.order(order.id)).status).toBe('attention');
      await page.context().close();
    } finally {
      const api = await ownerApi();
      await callAction(api, 'orders.refund', { orderId: order.id });
      await api.dispose();
      await removeStaff(helper);
    }
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (inventario). Un pedido en revisión por "monto distinto" conserva su reserva de stock
  // (stock_state = 'reserved'). Al reembolsarlo desde el panel, setStatus('refunded') en
  // backend/src/lib/orders.ts no libera la reserva, y la acción refund de backend/src/actions/orders.ts solo
  // devuelve unidades si stock_state = 'sold'. Resultado: el pedido queda reembolsado y cerrado, pero sus
  // unidades siguen "apartadas" para siempre (Inventario las muestra en "Apartado" y no se pueden vender),
  // aunque se marque "Devolver las unidades al inventario". Tampoco las suelta la tarea de reservas vencidas,
  // que solo mira pedidos pendientes o en proceso.
  test('reembolsar un pedido en revisión libera las unidades que tenía apartadas', async ({ request }) => {
    const v = lata('americano-ice');
    const before = await db.stock(v.id);
    const order = await attentionOrder(request, { items: [{ variantId: v.id, qty: 4 }] });
    expect(await db.stock(v.id)).toBe(before - 4);
    expect((await db.order(order.id)).stock_state).toBe('reserved');
    const api = await ownerApi();
    expect((await callAction(api, 'orders.refund', { orderId: order.id, restock: 'on' })).ok()).toBe(true);
    await api.dispose();
    try {
      expect((await db.order(order.id)).status).toBe('refunded');
      // El pedido está cerrado y con la plata devuelta: sus 4 unidades deberían volver a estar disponibles.
      expect.soft((await db.order(order.id)).stock_state).not.toBe('reserved');
      expect.soft(await db.stock(v.id)).toBe(before);
    } finally {
      // La prueba no deja el inventario descuadrado.
      await sql`update "order" set stock_state = 'released' where id = ${order.id}`;
      await db.setStock(v.id, before);
    }
  });

  test('"Consultar estado en Mercado Pago" aplica un pago cuyo aviso nunca llegó', async ({ page, request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('consulta') });
    await openOrder(page, order);
    const sync = page.getByRole('button', { name: 'Consultar estado en Mercado Pago' });

    // Mercado Pago caído: se avisa y no cambia nada.
    await mocks.failMp(503, 1);
    try {
      await sync.click();
      await expect(failed(page)).toHaveText('Mercado Pago no respondió. Inténtalo de nuevo en un momento.');
    } finally {
      await mocks.failMp(0, 0);
    }
    expect((await db.order(order.id)).status).toBe('pending');

    // Sin novedad: sigue esperando el pago.
    await sync.click();
    await expect(done(page)).toHaveText('Sin cambios: en Mercado Pago el pedido sigue «Esperando pago».');
    await expect(statusBadge(page)).toHaveText('Esperando pago');

    // El cliente pagó y el webhook se perdió.
    await mocks.setMpOrder(order.mpOrderId, { status: 'processed', status_detail: 'accredited' });
    await sync.click();
    await expect(statusBadge(page)).toHaveText('Pagado');
    await expect(timeline(page).first()).toContainText('Pago aprobado en Mercado Pago');
    expect(await db.order(order.id)).toMatchObject({ status: 'paid', stock_state: 'sold' });
    expect((await db.emails(order.id)).map((e) => e.kind).sort()).toEqual(['customer_paid', 'team_paid']);

    // Y si Mercado Pago reporta otro monto, avisa por qué no lo aplicó.
    const odd = await startOrder(request, { items: [ebookItem()] });
    await mocks.setMpOrder(odd.mpOrderId, { status: 'processed', status_detail: 'accredited', total_amount: '5' });
    const api = await ownerApi();
    const mismatch = await actionError(await callAction(api, 'orders.sync', { orderId: odd.id }));
    expect(mismatch).toMatchObject({ status: 409 });
    expect(mismatch!.message).toMatch(/^Mercado Pago recibió \$\s5, pero el pedido vale \$\s29\.000\. El pedido queda en revisión\.$/);
    expect((await db.order(odd.id)).status).toBe('attention');
    await callAction(api, 'orders.refund', { orderId: odd.id });
    await api.dispose();
    await sql`update "order" set fulfillment = 'delivered' where id = ${order.id}`;
  });
});
