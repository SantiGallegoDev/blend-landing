// E-books: entrega por enlace con vencimiento y límite de descargas, y protección del PDF.
import { expect, test, type APIRequestContext } from '@playwright/test';
import { API_ORIGIN } from '../setup/env';
import { db, sql } from '../helpers/db';
import { linksIn, waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { customer, lata, paidOrder, randomIp, seed, startOrder } from '../helpers/shop';

const ebookItem = () => ({ items: [{ variantId: seed().ebook.variantId, qty: 1 }] });
const hop = (request: APIRequestContext, link: string, ip = randomIp()) => request.get(link, { maxRedirects: 0, headers: { 'x-forwarded-for': ip } });

// Compra un e-book y devuelve el enlace de descarga que llegó por correo.
async function buyEbook(request: APIRequestContext, tag = 'lector') {
  const order = await paidOrder(request, { ...ebookItem(), customer: customer(tag) });
  const mail = await waitForEmail({ to: order.customer.email, subject: order.number });
  const link = linksIn(mail.text).find((l) => l.startsWith(`${API_ORIGIN}/d/`));
  expect(link, 'enlace de descarga en el correo').toBeTruthy();
  return { order, mail, link: link! };
}

test.describe('entrega de e-books', () => {
  test('al pagar llega el correo con el enlace y el PDF se descarga', async ({ request }) => {
    const { order, mail, link } = await buyEbook(request);
    expect(mail.subject).toBe(`Blend: tus e-books del pedido ${order.number}`);
    expect(await db.order(order.id)).toMatchObject({ status: 'paid', fulfillment: 'not_required', stock_state: 'none' });
    const [grant] = await db.grants(order.id);
    expect(grant).toMatchObject({ downloads: 0, max_downloads: 5, revoked_at: null });
    const days = (grant.expires_at.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    // El token no se guarda en claro.
    expect(link).not.toContain(grant.token_hash);

    const first = await hop(request, link);
    expect(first.status()).toBe(302);
    const signed = first.headers().location;
    expect(signed).toContain('/api/files?');
    const file = await request.get(signed);
    expect(file.status()).toBe(200);
    expect(file.headers()['content-type']).toBe('application/pdf');
    expect(file.headers()['content-disposition']).toBe('attachment; filename="guia-de-prueba.pdf"');
    expect((await file.body()).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await db.grants(order.id))[0].downloads).toBe(1);
  });

  test('el enlace admite 5 descargas y después deja de funcionar', async ({ request }) => {
    const { order, link } = await buyEbook(request, 'limite');
    const ip = randomIp();
    for (let i = 1; i <= 5; i++) expect((await hop(request, link, ip)).status(), `descarga ${i}`).toBe(302);
    const sixth = await hop(request, link, ip);
    expect(sixth.status()).toBe(410);
    expect(await sixth.text()).toContain('Este enlace ya no funciona');
    expect((await db.grants(order.id))[0].downloads).toBe(5);
  });

  test('clics simultáneos no se saltan el límite', async ({ request }) => {
    const { order, link } = await buyEbook(request, 'simultaneo');
    const statuses = await Promise.all(Array.from({ length: 12 }, () => hop(request, link).then((r) => r.status())));
    expect(statuses.filter((s) => s === 302)).toHaveLength(5);
    expect(statuses.filter((s) => s === 410)).toHaveLength(7);
    expect((await db.grants(order.id))[0].downloads).toBe(5);
  });

  test('enlace vencido o inventado', async ({ request }) => {
    const { order, link } = await buyEbook(request, 'vencido');
    await sql`update download_grant set expires_at = now() - interval '1 minute' where order_id = ${order.id}`;
    expect((await hop(request, link)).status()).toBe(410);
    expect((await hop(request, `${API_ORIGIN}/d/${'x'.repeat(43)}`)).status()).toBe(410);
    const short = await hop(request, `${API_ORIGIN}/d/abc`);
    expect(short.status()).toBe(404);
    expect(await short.text()).toContain('Enlace no válido');
  });

  test('la URL firmada del archivo no se puede alterar ni reutilizar para otro archivo', async ({ request }) => {
    const { link } = await buyEbook(request, 'firma');
    const signed = new URL((await hop(request, link)).headers().location);
    const tamper = (change: (u: URL) => void) => {
      const u = new URL(signed);
      change(u);
      return request.get(u.toString());
    };
    expect((await tamper((u) => u.searchParams.set('sig', 'A'.repeat(43)))).status()).toBe(404);
    expect((await tamper((u) => u.searchParams.set('key', 'private/ebooks/otro.pdf'))).status()).toBe(404);
    expect((await tamper((u) => u.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 3600)))).status()).toBe(404);
    expect((await tamper((u) => u.searchParams.set('name', 'otro.pdf'))).status()).toBe(404);
    expect((await tamper((u) => u.searchParams.delete('sig'))).status()).toBe(404);
    // Sin tocar, sigue sirviendo.
    expect((await request.get(signed.toString())).status()).toBe(200);
  });

  test('el PDF no es alcanzable por las rutas públicas', async ({ request }) => {
    const [p] = await sql<{ file_key: string }[]>`select file_key from product where id = ${seed().ebook.productId}`;
    const name = p.file_key.split('/').pop()!;
    const paths = [
      `/${p.file_key}`,
      `/media/${name}`,
      `/media/${encodeURIComponent(`../${p.file_key}`)}`,
      `/api/files?key=${encodeURIComponent(p.file_key)}`,
      `/api/files?key=${encodeURIComponent(p.file_key)}&exp=9999999999&name=x.pdf&sig=`,
    ];
    for (const path of paths) expect((await request.get(`${API_ORIGIN}${path}`)).status(), path).toBe(404);
  });

  test('pedido sin pagar: no hay enlaces; reembolsado: el enlace muere', async ({ request }) => {
    const pending = await startOrder(request, ebookItem());
    expect(await db.grants(pending.id)).toHaveLength(0);

    const { order, link } = await buyEbook(request, 'devuelto');
    await mocks.setMpOrder(order.mpOrderId, { status: 'refunded', status_detail: 'refunded' });
    await mocks.webhook(order.mpOrderId);
    expect((await db.order(order.id)).status).toBe('refunded');
    expect((await hop(request, link)).status()).toBe(410);
  });

  test('pedido mixto: el correo trae el enlace y los datos de entrega', async ({ request }) => {
    const order = await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }, { variantId: lata('sunset').id, qty: 1 }], customer: customer('mixto') });
    const mail = await waitForEmail({ to: order.customer.email, subject: order.number });
    expect(mail.subject).toBe(`Blend: tu pedido ${order.number} está confirmado`);
    expect(linksIn(mail.text).some((l) => l.startsWith(`${API_ORIGIN}/d/`))).toBe(true);
    expect(mail.text).toContain('Sunset');
    expect(await db.order(order.id)).toMatchObject({ has_digital: true, has_physical: true, fulfillment: 'pending' });
  });

  test('límite de intentos de descarga por IP', async ({ request }) => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await hop(request, `${API_ORIGIN}/d/${'y'.repeat(43)}`, ip)).status());
    expect(statuses.slice(0, 30).every((s) => s === 410)).toBe(true);
    expect(statuses[31]).toBe(429);
  });
});
