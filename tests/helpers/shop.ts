// Ayudantes para comprar por la API pública igual que lo hace la web.
import { readFileSync } from 'node:fs';
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { API_ORIGIN, SEED_INFO, SITE_ORIGIN } from '../setup/env';
import { mocks, OUTCOME } from './mocks';

export type SeedVariant = { id: string; name: string; sku: string | null; price: number; trackStock: boolean; slug: string; product: string; type: 'drink' | 'ebook'; line: string | null };
export type SeedBundle = { id: string; slug: string; name: string; size: number; price: number; pricing: 'fixed' | 'per_item'; variantIds: string[] };
export type Seed = {
  variants: SeedVariant[];
  bundles: SeedBundle[];
  ebook: { productId: string; name: string; slug: string; variantId: string; price: number };
  delivery: { fee: number; cities: string[]; note: string };
};

let cached: Seed | null = null;
// Catálogo que dejó sembrado el arranque (ids reales de la base de pruebas).
export function seed(): Seed {
  cached ??= JSON.parse(readFileSync(SEED_INFO, 'utf8')) as Seed;
  return cached;
}
export const lata = (slug: string) => seed().variants.find((v) => v.slug === slug && /lata/i.test(v.name))!;
export const litro = (slug: string) => seed().variants.find((v) => v.slug === slug && /litro/i.test(v.name))!;
export const sixPack = () => seed().bundles.find((b) => b.slug === 'six-pack-flow')!;

let n = 0;
export function customer(tag = 'cliente') {
  const id = `${Date.now().toString(36)}${++n}${Math.floor(Math.random() * 1e4)}`;
  return { name: `Cliente Prueba ${id}`, email: `${tag}.${id}@clientes.test`, phone: '300 123 4567' };
}
export const delivery = (city = 'Armenia') => ({ city, address: 'Calle 10 # 14-25, apto 301', notes: 'Dejar en portería' });

// IP distinta en cada llamada: el checkout admite 10 intentos por IP cada 10 minutos.
export const randomIp = () => `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;

export type CheckoutBody = {
  items?: { variantId: string; qty: number }[];
  bundles?: { bundleId: string; picks: { variantId: string; qty: number }[] }[];
  customer?: { name: string; email: string; phone: string };
  delivery?: { city: string; address: string; notes?: string };
  consent?: boolean;
};

// POST /api/checkout con el Origin de la web (el backend rechaza cualquier otro).
export function postCheckout(request: APIRequestContext, body: unknown, opts: { ip?: string; origin?: string | null } = {}): Promise<APIResponse> {
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? randomIp() };
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE_ORIGIN;
  return request.post(`${API_ORIGIN}/api/checkout`, { headers, data: body });
}

export type Started = { id: string; number: string; token: string; checkoutUrl: string; mpOrderId: string; customer: { name: string; email: string; phone: string } };

// Inicia un pedido válido y devuelve sus datos (incluido el id de la orden en el simulador de Mercado Pago).
export async function startOrder(request: APIRequestContext, body: CheckoutBody, opts: { ip?: string } = {}): Promise<Started> {
  const who = body.customer ?? customer();
  const physical = (body.bundles?.length ?? 0) > 0 || (body.items ?? []).some((i) => seed().variants.find((v) => v.id === i.variantId)?.type !== 'ebook');
  const res = await postCheckout(request, { consent: true, ...body, customer: who, delivery: body.delivery ?? (physical ? delivery() : undefined) }, opts);
  expect(res.status(), `checkout: ${await res.text()}`).toBe(201);
  const json = (await res.json()) as Omit<Started, 'mpOrderId' | 'customer'>;
  return { ...json, mpOrderId: json.checkoutUrl.split('/').pop()!, customer: who };
}

// Paga (o rechaza, o deja pendiente) en el simulador y espera a que el backend procese el aviso.
export async function settle(order: Pick<Started, 'mpOrderId'>, outcome: keyof typeof OUTCOME = 'approved') {
  const { status } = await mocks.settle(order.mpOrderId, outcome);
  expect(status, 'respuesta del webhook').toBe(200);
}

// Pedido pagado de principio a fin.
export async function paidOrder(request: APIRequestContext, body: CheckoutBody): Promise<Started> {
  const order = await startOrder(request, body);
  await settle(order, 'approved');
  return order;
}

export const publicOrder = (request: APIRequestContext, id: string, token: string, ip = randomIp()) =>
  request.get(`${API_ORIGIN}/api/orders/${id}?t=${encodeURIComponent(token)}`, { headers: { origin: SITE_ORIGIN, 'x-forwarded-for': ip } });
