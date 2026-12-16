// Definiciones compartidas por las pantallas de pedidos: qué es "por despachar", cuándo un pedido ya
// fue cobrado, cómo se busca y cómo se cuenta su historia en palabras sencillas.
import { and, eq, exists, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db, schema } from '../db';
import { formatCOP } from './format';
import { positiveInt } from './params';

type Order = typeof schema.order.$inferSelect;

// ── Por despachar ──────────────────────────────────────────────────────────

// Una sola definición para el menú, el inicio y la pestaña: pedidos pagados que todavía no se entregan
// (por preparar, preparando o en camino).
export const TO_SHIP = ['pending', 'preparing', 'dispatched'] as const;
export const toShipWhere = () => and(eq(schema.order.status, 'paid'), inArray(schema.order.fulfillment, [...TO_SHIP]));
export const countToShip = () => db.$count(schema.order, toShipWhere());

// ── Cobrado ────────────────────────────────────────────────────────────────

// Mercado Pago ya recibió la plata (aunque el pedido haya quedado en revisión): no se cancela, se reembolsa.
export const isCharged = (o: Pick<Order, 'paidAt' | 'mpStatus'>) => !!o.paidAt || o.mpStatus === 'processed';
export const chargedWhere = () => or(sql`${schema.order.paidAt} is not null`, eq(schema.order.mpStatus, 'processed'));

// ── Pedidos en revisión ────────────────────────────────────────────────────

export type AttentionReason =
  | { kind: 'stock'; products: string[] }
  | { kind: 'amount'; paid: number; expected: number }
  | { kind: 'currency'; currency: string }
  | { kind: 'other' };

// El motivo en palabras sencillas: se guarda en el historial, va en el aviso al equipo y se muestra en el pedido.
export function attentionText(r: AttentionReason): string {
  switch (r.kind) {
    case 'stock':
      return r.products.length
        ? `El pago llegó tarde y ya no quedan unidades suficientes de ${listOf(r.products)}.`
        : 'El pago llegó tarde y ya no quedan unidades suficientes para todo el pedido.';
    case 'amount':
      return `Mercado Pago recibió ${formatCOP(r.paid)}, pero el pedido vale ${formatCOP(r.expected)}.`;
    case 'currency':
      return `El pago llegó en otra moneda (${r.currency}), no en pesos colombianos.`;
    default:
      return 'El pago llegó, pero el pedido no se pudo confirmar solo.';
  }
}

// Qué hacer, según el motivo.
export function attentionAdvice(kind: AttentionReason['kind']): string {
  if (kind === 'stock') return 'Si puedes completar el pedido, carga las unidades en Inventario y confírmalo. Si no, habla con el cliente y devuélvele el dinero.';
  if (kind === 'amount' || kind === 'currency') return 'No lo entregues todavía. Habla con el cliente y, si el pago no corresponde, devuélvele el dinero.';
  return 'Habla con el cliente antes de entregar. Si no se puede completar, devuélvele el dinero.';
}

// Por qué quedó en revisión un pedido, a partir de cómo quedó guardado.
export function attentionKind(o: Pick<Order, 'paidAt' | 'stockState' | 'stockLines'>, lastMessage?: string | null): AttentionReason['kind'] {
  if (lastMessage && /moneda/i.test(lastMessage)) return 'currency';
  if (lastMessage && /(monto|recibió)/i.test(lastMessage)) return 'amount';
  if (o.paidAt && o.stockState === 'released' && o.stockLines.length) return 'stock';
  return lastMessage && /(stock|unidades)/i.test(lastMessage) ? 'stock' : 'other';
}

// Productos del pedido que hoy no alcanzan en el inventario ("Sunset (1 litro)").
export async function missingStock(o: Pick<Order, 'stockLines'>, exec: Pick<typeof db, 'select'> = db): Promise<string[]> {
  if (!o.stockLines.length) return [];
  const rows = await exec
    .select({ id: schema.variant.id, stock: schema.variant.stock, variant: schema.variant.name, product: schema.product.name })
    .from(schema.variant)
    .innerJoin(schema.product, eq(schema.variant.productId, schema.product.id))
    .where(inArray(schema.variant.id, o.stockLines.map((l) => l.variantId)));
  return o.stockLines.flatMap((l) => {
    const v = rows.find((r) => r.id === l.variantId);
    return v && v.stock < l.qty ? [`${v.product} (${v.variant})`] : [];
  });
}

const listOf = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`);

// ── Historial en palabras ──────────────────────────────────────────────────

const statusWord: Record<string, string> = {
  pending: 'esperando pago',
  processing: 'pago en proceso',
  paid: 'pagado',
  failed: 'pago rechazado',
  canceled: 'cancelado',
  refunded: 'reembolsado',
  attention: 'en revisión',
};

// Los eventos antiguos quedaron guardados con términos internos: se traducen al mostrarlos (no se tocan en la base).
export function eventText(message: string): string {
  let m = message.match(/^Checkout iniciado por (.+)$/);
  if (m) return `El cliente empezó el pedido por ${m[1]}. Todavía no ha pagado.`;
  m = message.match(/^Se ignoró el cambio a "(\w+)" \(el pedido está (\w+)\)$/);
  if (m) return `Mercado Pago avisó “${statusWord[m[1]] ?? m[1]}”, pero el pedido ya estaba ${statusWord[m[2]] ?? m[2]}: no se cambió nada.`;
  m = message.match(/^(.+ en Mercado Pago) \([\w\s/]+\)(\. Ya no hay stock.*)?$/);
  if (m) return m[2] ? 'Pago aprobado en Mercado Pago, pero ya no quedan unidades suficientes para todo el pedido.' : m[1];
  m = message.match(/^Mercado Pago reporta un monto \(([\d.]+)\) distinto al del pedido \((\d+)\)/);
  if (m) return attentionText({ kind: 'amount', paid: Math.round(Number(m[1])), expected: Number(m[2]) });
  m = message.match(/^Moneda inesperada \((\w+)\)/);
  if (m) return attentionText({ kind: 'currency', currency: m[1] });
  m = message.match(/^No se pudo crear el pago en Mercado Pago/);
  if (m) return 'No se pudo abrir el pago en Mercado Pago: el pedido se cerró sin cobrar.';
  return message;
}

// ── WhatsApp con el mensaje ya escrito ─────────────────────────────────────

export const waPhone = (phone: string) => phone.replace(/\D/g, '').replace(/^(?!57)(\d{10})$/, '57$1');

export function whatsappMessage(o: Pick<Order, 'customerName' | 'status' | 'fulfillment' | 'hasPhysical' | 'hasDigital'>, number: string): string {
  const name = o.customerName.trim().split(/\s+/)[0];
  const hi = `Hola ${name}, te escribimos de Blend`;
  if (o.status === 'paid' && o.hasPhysical) {
    if (o.fulfillment === 'dispatched') return `Hola ${name}, tu pedido ${number} de Blend ya va en camino.`;
    if (o.fulfillment === 'delivered') return `${hi}. ¿Cómo te llegó tu pedido ${number}?`;
    return `${hi} por tu pedido ${number}. Ya lo estamos preparando. ¿A qué hora te queda bien recibirlo?`;
  }
  if (o.status === 'paid') return `${hi} por tu pedido ${number}. ¿Pudiste descargar tus e-books sin problema?`;
  if (o.status === 'attention') return `${hi}. Recibimos el pago de tu pedido ${number} y lo estamos revisando. Te contamos por aquí.`;
  if (o.status === 'pending' || o.status === 'processing') return `${hi}. Vimos tu pedido ${number} y todavía no nos aparece el pago. ¿Te ayudamos a terminarlo?`;
  if (o.status === 'refunded') return `${hi}. Ya devolvimos el dinero de tu pedido ${number}. El banco puede tardar unos días en mostrarlo.`;
  return `${hi} por tu pedido ${number}.`;
}

export const whatsappLink = (o: Parameters<typeof whatsappMessage>[0] & Pick<Order, 'phone'>, number: string) =>
  `https://wa.me/${waPhone(o.phone)}?text=${encodeURIComponent(whatsappMessage(o, number))}`;

// ── Búsqueda ───────────────────────────────────────────────────────────────

const ACCENTS_FROM = 'áàäâãéèëêíìïîóòöôõúùüûñçÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇ';
const ACCENTS_TO = 'aaaaaeeeeiiiiooooouuuuncaaaaaeeeeiiiiooooouuuunc';

// Sin tildes ni mayúsculas, del lado de Postgres. Con translate() y no con la extensión unaccent:
// así no depende de que la extensión esté instalada.
const plain = (column: SQL | typeof schema.order.customerName | typeof schema.order.city | typeof schema.orderItem.name) =>
  sql`translate(lower(${column}), ${ACCENTS_FROM}, ${ACCENTS_TO})`;

// Lo mismo del lado del servidor, para lo que escribe la persona.
export const plainText = (text: string) => text.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();

// % y _ son comodines de LIKE: se escapan para que busquen el carácter tal cual.
const likeEscape = (text: string) => text.replace(/[\\%_]/g, '\\$&');

// "BLD-1004", "bld 1004", "#1004" o "1004".
export function orderNumberFrom(search: string): number | null {
  return positiveInt(search.trim().replace(/^(?:bld)?[\s#-]*/i, ''));
}

// Busca en todos los pedidos por número, nombre, correo, teléfono, ciudad o producto.
export function orderSearchWhere(search: string): SQL | undefined {
  // Dos espacios seguidos (pasa al escribir en el celular) cuentan como uno.
  const text = search.trim().replace(/\s+/g, ' ');
  if (!text) return undefined;
  const like = `%${likeEscape(plainText(text))}%`;
  const number = orderNumberFrom(text);
  // Teléfono: solo dígitos, sin espacios, guiones ni el +57 del país.
  const phoneLike = /^[\d\s()+.-]+$/.test(text);
  const digits = text.replace(/\D/g, '').replace(/^57(?=\d{10}$)/, '');
  const conditions: (SQL | undefined)[] = [
    sql`${plain(schema.order.customerName)} like ${like}`,
    ilike(schema.order.email, `%${likeEscape(text)}%`),
    sql`${plain(schema.order.city)} like ${like}`,
    exists(
      db
        .select({ one: sql`1` })
        .from(schema.orderItem)
        .where(and(eq(schema.orderItem.orderId, schema.order.id), sql`${plain(schema.orderItem.name)} like ${like}`)),
    ),
  ];
  if (number) conditions.push(eq(schema.order.number, number));
  if (phoneLike && digits.length >= 4) conditions.push(sql`regexp_replace(${schema.order.phone}, '[^0-9]', '', 'g') like ${`%${digits}%`}`);
  return or(...conditions);
}

// Resumen de lo que lleva un pedido para las listas: "2 × Detox, 1 × Six pack Flow".
export function itemsSummary(items: { quantity: number; name: string }[], max = 3): string {
  const parts = items.slice(0, max).map((i) => `${i.quantity} × ${i.name}`);
  if (items.length > max) parts.push(`y ${items.length - max} más`);
  return parts.join(', ');
}
