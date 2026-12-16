// POST /api/checkout: validaciones, cálculo del total en el servidor, reserva de stock
// y creación del cobro en Mercado Pago (simulado).
import { expect, test } from '@playwright/test';
import { API_ORIGIN, DELIVERY_FEE, SITE_ORIGIN } from '../setup/env';
import { db } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, delivery, lata, litro, postCheckout, publicOrder, randomIp, seed, sixPack, startOrder } from '../helpers/shop';

const valid = (extra: Record<string, unknown> = {}) => ({
  items: [{ variantId: lata('detox').id, qty: 1 }],
  customer: customer(),
  delivery: delivery(),
  consent: true,
  ...extra,
});

test.describe('checkout: quién puede llamarlo', () => {
  test('rechaza peticiones que no vienen de la web', async ({ request }) => {
    const other = await postCheckout(request, valid(), { origin: 'https://tienda-falsa.example' });
    expect(other.status()).toBe(403);
    expect((await other.json()).error).toBe('Origen no permitido.');
    const none = await postCheckout(request, valid(), { origin: null });
    expect(none.status()).toBe(403);
  });

  test('límite: 10 intentos por IP cada 10 minutos', async ({ request }) => {
    const ip = randomIp();
    for (let i = 0; i < 10; i++) expect((await postCheckout(request, {}, { ip })).status(), `intento ${i + 1}`).toBe(400);
    const blocked = await postCheckout(request, valid(), { ip });
    expect(blocked.status()).toBe(429);
    expect((await blocked.json()).error).toBe('Hiciste demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.');
    // Otra IP sigue pudiendo comprar.
    expect((await postCheckout(request, valid())).status()).toBe(201);
  });

  test('rechaza cuerpos demasiado grandes', async ({ request }) => {
    const res = await postCheckout(request, valid({ relleno: 'x'.repeat(40_000) }));
    expect(res.status()).toBe(413);
  });
});

test.describe('checkout: validación de datos', () => {
  test('cuerpo vacío: pide los datos del cliente y la autorización', async ({ request }) => {
    const res = await postCheckout(request, {});
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Revisa los datos del formulario.');
    expect(body.issues.map((i: any) => i.path)).toEqual(expect.arrayContaining(['customer', 'consent']));
  });

  test('carrito vacío', async ({ request }) => {
    const res = await postCheckout(request, valid({ items: [] }));
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe('El carrito está vacío.');
  });

  test('sin autorización de tratamiento de datos no hay pedido', async ({ request }) => {
    const res = await postCheckout(request, valid({ consent: false }));
    expect(res.status()).toBe(400);
    expect((await res.json()).issues[0]).toMatchObject({ path: 'consent', message: 'Debes aceptar el tratamiento de datos' });
  });

  test('correo, teléfono y nombre inválidos', async ({ request }) => {
    const res = await postCheckout(request, valid({ customer: { name: 'A', email: 'no-es-correo', phone: 'abc' } }));
    expect(res.status()).toBe(400);
    const paths = (await res.json()).issues.map((i: any) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['customer.name', 'customer.email', 'customer.phone']));
  });

  test('cantidades inválidas (cero, negativas, decimales o absurdas)', async ({ request }) => {
    for (const qty of [0, -1, 1.5, 51, '2']) {
      const res = await postCheckout(request, valid({ items: [{ variantId: lata('detox').id, qty }] }));
      expect(res.status(), `qty ${qty}`).toBe(400);
    }
  });

  test('bebidas sin dirección de entrega', async ({ request }) => {
    const res = await postCheckout(request, valid({ delivery: undefined }));
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe('Escribe la dirección de entrega.');
  });

  test('no se entrega fuera del Quindío', async ({ request }) => {
    const res = await postCheckout(request, valid({ delivery: delivery('Pereira') }));
    expect(res.status()).toBe(400);
    expect((await res.json()).issues[0]).toMatchObject({ path: 'delivery.city', message: 'Elige un municipio del Quindío' });
  });

  test('municipio del Quindío desactivado en el panel', async ({ request }) => {
    const before = await db.delivery();
    await db.setDelivery({ ...before, cities: before.cities.filter((c) => c !== 'Salento') });
    try {
      const res = await postCheckout(request, valid({ delivery: delivery('Salento') }));
      expect(res.status()).toBe(400);
      expect((await res.json()).error).toBe('Por ahora no hacemos entregas en Salento.');
    } finally {
      await db.setDelivery(before);
    }
  });

  test('domicilio sin precio configurado: las bebidas no se pueden pagar en línea', async ({ request }) => {
    const before = await db.delivery();
    await db.setDelivery({ ...before, fee: null });
    try {
      const res = await postCheckout(request, valid());
      expect(res.status()).toBe(503);
      expect((await res.json()).error).toContain('WhatsApp');
      // Un e-book sí se puede pagar: no necesita domicilio.
      const ebook = await postCheckout(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }], customer: customer(), consent: true });
      expect(ebook.status()).toBe(201);
    } finally {
      await db.setDelivery(before);
    }
  });

  test('producto inexistente o en borrador', async ({ request }) => {
    const ghost = await postCheckout(request, valid({ items: [{ variantId: '11111111-2222-4333-8444-555555555555', qty: 1 }] }));
    expect(ghost.status()).toBe(409);
    expect((await ghost.json()).error).toContain('ya no está disponible');
    const draft = seed().variants.find((v) => v.slug === 'borrador-02')!;
    const res = await postCheckout(request, { items: [{ variantId: draft.id, qty: 1 }], customer: customer(), consent: true });
    expect(res.status()).toBe(409);
  });

  test('los e-books se compran de a uno', async ({ request }) => {
    const res = await postCheckout(request, { items: [{ variantId: seed().ebook.variantId, qty: 2 }], customer: customer(), consent: true });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe('Cada e-book se compra una sola vez por pedido.');
  });

  test('combo: exige exactamente 6 unidades y solo sabores elegibles', async ({ request }) => {
    const combo = sixPack();
    const five = await postCheckout(request, valid({ items: [], bundles: [{ bundleId: combo.id, picks: [{ variantId: lata('detox').id, qty: 5 }] }] }));
    expect(five.status()).toBe(400);
    expect((await five.json()).error).toBe('Six pack Flow lleva exactamente 6 unidades.');

    const coffee = await postCheckout(request, valid({ items: [], bundles: [{ bundleId: combo.id, picks: [{ variantId: lata('latte-ice').id, qty: 6 }] }] }));
    expect(coffee.status()).toBe(400);
    expect((await coffee.json()).error).toBe('Ese sabor no se puede elegir en Six pack Flow.');

    const ghost = await postCheckout(request, valid({ items: [], bundles: [{ bundleId: '11111111-2222-4333-8444-555555555555', picks: [{ variantId: lata('detox').id, qty: 6 }] }] }));
    expect(ghost.status()).toBe(409);
  });

  test('sin stock suficiente: avisa cuál producto y no deja nada a medias', async ({ request }) => {
    const v = lata('pink-cloud');
    const other = litro('sunset');
    const before = await db.stock(v.id);
    const otherBefore = await db.stock(other.id);
    await db.setStock(v.id, 2);
    const who = customer('sinstock');
    try {
      // La primera línea alcanza y la segunda no: la reserva de la primera se deshace.
      const res = await postCheckout(request, valid({ customer: who, items: [{ variantId: other.id, qty: 1 }, { variantId: v.id, qty: 3 }] }));
      expect(res.status()).toBe(409);
      expect((await res.json()).error).toBe('No hay suficientes unidades de Pink Cloud (Lata 330 ml). Ajusta la cantidad.');
      expect(await db.stock(v.id)).toBe(2);
      expect(await db.stock(other.id)).toBe(otherBefore);
      expect(await db.ordersByEmail(who.email)).toHaveLength(0);
    } finally {
      await db.setStock(v.id, before);
    }
  });
});

test.describe('checkout: pedido creado', () => {
  test('bebidas: el servidor calcula el total, aparta el stock y crea el cobro', async ({ request }) => {
    const detox = lata('detox');
    const sunset = litro('sunset');
    const stockDetox = await db.stock(detox.id);
    const stockSunset = await db.stock(sunset.id);
    const ip = randomIp();
    const who = customer('bebidas');

    const order = await startOrder(request, { customer: who, items: [{ variantId: detox.id, qty: 2 }, { variantId: sunset.id, qty: 1 }], delivery: delivery('Calarcá') }, { ip });
    expect(order.number).toMatch(/^BLD-\d{4,}$/);
    expect(order.token.length).toBeGreaterThan(30);

    const subtotal = 2 * detox.price + sunset.price;
    const row = await db.order(order.id);
    expect(row).toMatchObject({
      status: 'pending',
      fulfillment: 'pending',
      subtotal,
      delivery_fee: DELIVERY_FEE,
      total: subtotal + DELIVERY_FEE,
      customer_name: who.name,
      email: who.email,
      city: 'Calarcá',
      address: 'Calle 10 # 14-25, apto 301',
      has_physical: true,
      has_digital: false,
      stock_state: 'reserved',
      consent_ip: ip,
      mp_order_id: order.mpOrderId,
      paid_at: null,
    });
    // La reserva dura 60 minutos.
    const minutes = (row.reserved_until!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(58);
    expect(minutes).toBeLessThan(61);

    expect(await db.stock(detox.id)).toBe(stockDetox - 2);
    expect(await db.stock(sunset.id)).toBe(stockSunset - 1);
    expect(await db.movements(detox.id, order.id)).toEqual([{ delta: -2, stock_after: stockDetox - 2, reason: 'reserve', note: null }]);
    expect((await db.events(order.id)).map((e) => e.type)).toEqual(['created']);

    // Lo que recibió Mercado Pago.
    const mp = await mocks.mpOrder(order.mpOrderId);
    expect(mp.idempotencyKey).toBe(order.id);
    expect(mp.external_reference).toBe(order.id);
    expect(mp.total_amount).toBe(String(subtotal + DELIVERY_FEE));
    expect(mp.request).toMatchObject({ type: 'online', processing_mode: 'manual', expiration_time: 'PT1H', payer: { email: who.email } });
    expect(mp.request!.items).toEqual([
      { title: 'Detox · Lata 330 ml', unit_price: '10000', quantity: 2 },
      { title: 'Sunset · 1 litro', unit_price: '25000', quantity: 1 },
      { title: 'Domicilio Calarcá', unit_price: String(DELIVERY_FEE), quantity: 1 },
    ]);
    const back = `${SITE_ORIGIN}/pedido?id=${order.id}&t=${order.token}`;
    expect(mp.request!.config.online).toMatchObject({ success_url: back, failure_url: back, pending_url: back });
    expect(order.checkoutUrl).toBe(mp.checkout_url);
  });

  test('ignora precios y totales que mande el navegador', async ({ request }) => {
    const detox = lata('detox');
    const order = await startOrder(request, { items: [{ variantId: detox.id, qty: 1, price: 1, unitPrice: 1 } as any], total: 1, deliveryFee: 0 } as any);
    const row = await db.order(order.id);
    expect(row.total).toBe(detox.price + DELIVERY_FEE);
    expect((await mocks.mpOrder(order.mpOrderId)).total_amount).toBe(String(detox.price + DELIVERY_FEE));
  });

  test('solo e-book: sin domicilio ni stock', async ({ request }) => {
    const ebook = seed().ebook;
    const order = await startOrder(request, { items: [{ variantId: ebook.variantId, qty: 1 }] });
    const row = await db.order(order.id);
    expect(row).toMatchObject({ total: ebook.price, delivery_fee: 0, has_physical: false, has_digital: true, fulfillment: 'not_required', stock_state: 'none', city: null, address: null });
    expect((await mocks.mpOrder(order.mpOrderId)).request!.items).toEqual([{ title: `${ebook.name} · PDF`, unit_price: String(ebook.price), quantity: 1 }]);
  });

  test('pedido mixto: e-book y bebida, con domicilio', async ({ request }) => {
    const ebook = seed().ebook;
    const latte = lata('latte-ice');
    const order = await startOrder(request, { items: [{ variantId: ebook.variantId, qty: 1 }, { variantId: latte.id, qty: 3 }] });
    const row = await db.order(order.id);
    expect(row).toMatchObject({ has_physical: true, has_digital: true, total: ebook.price + 3 * latte.price + DELIVERY_FEE, fulfillment: 'pending', stock_state: 'reserved' });
    expect(row.stock_lines).toEqual([{ variantId: latte.id, qty: 3 }]);
  });

  test('six pack: precio fijo de la caja y reserva por sabor', async ({ request }) => {
    const combo = sixPack();
    const detox = lata('detox');
    const pink = lata('pink-cloud');
    const before = { detox: await db.stock(detox.id), pink: await db.stock(pink.id) };
    const order = await startOrder(request, { bundles: [{ bundleId: combo.id, picks: [{ variantId: detox.id, qty: 4 }, { variantId: pink.id, qty: 2 }] }] });
    const row = await db.order(order.id);
    expect(row.total).toBe(combo.price + DELIVERY_FEE);
    expect(await db.stock(detox.id)).toBe(before.detox - 4);
    expect(await db.stock(pink.id)).toBe(before.pink - 2);
    const [item] = await db.items(order.id);
    expect(item).toMatchObject({ name: 'Six pack Flow', variant_name: '4 × Detox, 2 × Pink Cloud', quantity: 1, unit_price: combo.price, bundle_id: combo.id });
    expect(item.bundle_contents).toEqual([
      { variantId: detox.id, name: 'Detox', qty: 4 },
      { variantId: pink.id, name: 'Pink Cloud', qty: 2 },
    ]);
    expect((await mocks.mpOrder(order.mpOrderId)).request!.items[0].title).toBe('Six pack Flow (4 × Detox, 2 × Pink Cloud)');
  });

  test('la misma variante suelta y dentro de un combo se reserva sumada', async ({ request }) => {
    const combo = sixPack();
    const sunset = lata('sunset');
    const before = await db.stock(sunset.id);
    const order = await startOrder(request, { items: [{ variantId: sunset.id, qty: 2 }], bundles: [{ bundleId: combo.id, picks: [{ variantId: sunset.id, qty: 6 }] }] });
    expect(await db.stock(sunset.id)).toBe(before - 8);
    expect((await db.order(order.id)).stock_lines).toEqual([{ variantId: sunset.id, qty: 8 }]);
  });

  test('si Mercado Pago falla, el pedido queda fallido y el stock vuelve', async ({ request }) => {
    const v = lata('americano-ice');
    const before = await db.stock(v.id);
    const who = customer('mpcaido');
    await mocks.failMp(500, 1);
    const res = await postCheckout(request, { items: [{ variantId: v.id, qty: 2 }], customer: who, delivery: delivery(), consent: true });
    expect(res.status()).toBe(502);
    expect((await res.json()).error).toBe('No pudimos abrir el pago. Inténtalo de nuevo en un momento.');
    const [row] = await db.ordersByEmail(who.email);
    expect(row).toMatchObject({ status: 'failed', stock_state: 'released', mp_order_id: null, fulfillment: 'canceled' });
    expect(await db.stock(v.id)).toBe(before);
    expect((await db.movements(v.id, row.id)).map((m) => m.reason)).toEqual(['reserve', 'release']);
  });
});

test.describe('consulta pública del pedido', () => {
  test('con el token correcto muestra el estado y oculta el correo', async ({ request }) => {
    const who = { ...customer(), email: 'maria.fernanda@clientes.test' };
    const order = await startOrder(request, { customer: who, items: [{ variantId: lata('detox').id, qty: 1 }] });
    const res = await publicOrder(request, order.id, order.token);
    expect(res.status()).toBe(200);
    expect(res.headers()['access-control-allow-origin']).toBe(SITE_ORIGIN);
    const body = await res.json();
    expect(body).toMatchObject({ number: order.number, status: 'pending', total: 10000 + DELIVERY_FEE, deliveryFee: DELIVERY_FEE, hasPhysical: true, city: 'Armenia', email: 'ma•••@clientes.test' });
    expect(body.items).toEqual([{ name: 'Detox', detail: 'Lata 330 ml', quantity: 1, total: 10000, isDigital: false }]);
    // Nada de datos de contacto ni de entrega completos.
    const text = JSON.stringify(body);
    expect(text).not.toContain(who.email);
    expect(text).not.toContain('Calle 10');
    expect(text).not.toContain(who.phone);
  });

  test('sin token, con token ajeno o con id inventado: 404', async ({ request }) => {
    const a = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const b = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    expect((await publicOrder(request, a.id, b.token)).status()).toBe(404);
    expect((await publicOrder(request, a.id, '')).status()).toBe(404);
    expect((await publicOrder(request, a.id, 'corto')).status()).toBe(404);
    expect((await publicOrder(request, '11111111-2222-4333-8444-555555555555', a.token)).status()).toBe(404);
    expect((await publicOrder(request, 'no-es-un-id', a.token)).status()).toBe(404);
    expect((await request.get(`${API_ORIGIN}/api/orders/${a.id}`)).status()).toBe(404);
  });

  test('límite de consultas por IP', async ({ request }) => {
    const order = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }] });
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 62; i++) statuses.push((await publicOrder(request, order.id, order.token, ip)).status());
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[61]).toBe(429);
  });
});
