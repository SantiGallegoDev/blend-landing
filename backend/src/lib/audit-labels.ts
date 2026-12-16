// Textos legibles para el registro de actividad: qué se hizo (etiqueta) y sobre qué (detalle en una frase).
import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { formatCOP, fulfillmentLabel, roleLabel, statusLabel } from './format';
import { isUuid } from './params';

export const actionLabel: Record<string, string> = {
  'auth.login': 'Inició sesión',
  'auth.login_failed': 'Intento de inicio de sesión fallido',
  'auth.logout': 'Cerró sesión',
  'auth.password_change': 'Cambió su contraseña',
  'auth.2fa_enable_start': 'Empezó a activar la verificación en dos pasos',
  'auth.backup_codes': 'Generó códigos de respaldo',
  'auth.passkey_add': 'Activó la entrada con huella o rostro',
  'auth.passkey_delete': 'Quitó una entrada con huella o rostro',
  'auth.remember': 'Pidió recordar este navegador',
  'session.revoke': 'Cerró una sesión',
  'invitation.create': 'Envió una invitación',
  'invitation.revoke': 'Anuló una invitación',
  'invitation.accept': 'Aceptó una invitación',
  'user.create_owner': 'Se creó la cuenta principal al instalar el panel',
  'user.role': 'Cambió un rol',
  'user.disable': 'Desactivó una cuenta',
  'user.enable': 'Reactivó una cuenta',
  'telegram.link_code': 'Generó un código para conectar un chat de Telegram',
  'telegram.chat_enable': 'Activó los avisos en un chat de Telegram',
  'telegram.chat_disable': 'Pausó los avisos en un chat de Telegram',
  'telegram.chat_remove': 'Quitó un chat de Telegram',
  'telegram.test': 'Envió un aviso de prueba por Telegram',
  'bundle.create': 'Creó un combo',
  'bundle.update': 'Editó un combo',
  'bundle.image_upload': 'Subió la foto de un combo',
  'bundle.image_delete': 'Quitó la foto de un combo',
  'delivery.save': 'Cambió las tarifas de domicilio',
  'order.cancel': 'Canceló un pedido',
  'order.confirm': 'Confirmó un pedido que estaba en revisión',
  'order.fulfillment': 'Cambió el estado de entrega',
  'order.refund': 'Reembolsó un pedido',
  'order.resend_downloads': 'Reenvió los enlaces de descarga',
  'product.create': 'Creó un producto',
  'product.update': 'Editó un producto',
  'product.file_upload': 'Subió el archivo de un e-book',
  'product.images_upload': 'Subió fotos de un producto',
  'stock.adjust': 'Ajustó el inventario',
  'site.publish': 'Publicó los cambios en la web',
  'site.publish_failed': 'Intentó publicar y falló',
};

type Log = typeof schema.auditLog.$inferSelect;

// text: la frase. link: a dónde ir para ver de qué se trata (el pedido, el producto…). Si la frase
// trae la marca {link}, el enlace va en ese punto; si no, al final.
export type AuditDetail = { text: string; link?: { href: string; label: string } };
export const LINK_MARK = '{link}';

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const quote = (s: string) => `«${s}»`;

// Un valor suelto, en palabras: sí/no, lista o texto.
function plainValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'sí' : 'no';
  if (Array.isArray(v)) return v.map(plainValue).join(', ');
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}: ${plainValue(x)}`).join(', ');
  return String(v);
}

// Para acciones sin frase propia: los datos guardados, sin llaves ni comillas.
function fallback(log: Log): string {
  const part = (v: unknown) => Object.entries(obj(v)).map(([k, x]) => `${k}: ${plainValue(x)}`).join(', ');
  return [part(log.before), part(log.after)].filter(Boolean).join(' → ');
}

// Carga de una vez los pedidos, productos, combos, presentaciones y personas que mencionan los registros.
export async function auditDetails(logs: Log[]): Promise<Map<number, AuditDetail>> {
  const ids = (entity: string, uuid = true) => [...new Set(logs.filter((l) => l.entity === entity && l.entityId && (!uuid || isUuid(l.entityId))).map((l) => l.entityId!))];
  const [orders, products, bundles, variants, users] = await Promise.all([
    ids('order').length ? db.select({ id: schema.order.id, number: schema.order.number }).from(schema.order).where(inArray(schema.order.id, ids('order'))) : [],
    ids('product').length ? db.select({ id: schema.product.id, name: schema.product.name }).from(schema.product).where(inArray(schema.product.id, ids('product'))) : [],
    ids('bundle').length ? db.select({ id: schema.bundle.id, name: schema.bundle.name }).from(schema.bundle).where(inArray(schema.bundle.id, ids('bundle'))) : [],
    ids('variant').length
      ? db
          .select({ id: schema.variant.id, name: schema.variant.name, productId: schema.product.id, product: schema.product.name })
          .from(schema.variant)
          .innerJoin(schema.product, eq(schema.variant.productId, schema.product.id))
          .where(inArray(schema.variant.id, ids('variant')))
      : [],
    ids('user', false).length ? db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, ids('user', false))) : [],
  ]);

  const details = new Map<number, AuditDetail>();
  for (const log of logs) {
    const before = obj(log.before);
    const after = obj(log.after);
    const [group] = log.action.split('.');
    let detail: AuditDetail | null = null;

    if (group === 'order') {
      const o = orders.find((x) => x.id === log.entityId);
      const link = o ? { href: `/admin/pedidos/${o.id}`, label: `BLD-${o.number}` } : undefined;
      const name = link ? `Pedido ${LINK_MARK}` : 'Un pedido que ya no existe';
      if (log.action === 'order.fulfillment') {
        detail = { text: `${name}: pasó de ${quote(fulfillmentLabel[str(before.fulfillment)] ?? str(before.fulfillment))} a ${quote(fulfillmentLabel[str(after.fulfillment)] ?? str(after.fulfillment))}.`, link };
      } else if (log.action === 'order.refund') {
        const total = typeof after.total === 'number' ? ` Devolvió ${formatCOP(after.total)}` : '';
        detail = { text: `${name}.${total}${total ? (after.restock ? ' y regresó las unidades al inventario.' : '.') : ''}`, link };
      } else {
        detail = { text: `${name}.`, link };
      }
    } else if (group === 'product') {
      const p = products.find((x) => x.id === log.entityId);
      const link = p ? { href: `/admin/productos/${p.id}`, label: p.name } : undefined;
      const extra: string[] = [];
      if (log.action === 'product.update') {
        if (before.name && after.name) extra.push(`nombre: de ${quote(str(before.name))} a ${quote(str(after.name))}`);
        if (before.status && after.status) extra.push(`pasó de ${quote(statusLabel[str(before.status)] ?? str(before.status))} a ${quote(statusLabel[str(after.status)] ?? str(after.status))}`);
        if (before.slug && after.slug) extra.push(`dirección en la web: de ${quote(str(before.slug))} a ${quote(str(after.slug))}`);
        if (Array.isArray(after.prices) && after.prices.length) extra.push(`precios: ${after.prices.map((x) => priceText(str(x))).join(', ')}`);
      } else if (log.action === 'product.images_upload' && typeof after.count === 'number') {
        extra.push(after.count === 1 ? '1 foto' : `${after.count} fotos`);
      } else if (log.action === 'product.file_upload' && after.fileName) {
        extra.push(`archivo ${quote(str(after.fileName))}`);
      }
      const who = link ? `Producto ${LINK_MARK}` : `Producto ${after.name ? quote(str(after.name)) : 'que ya no existe'}`;
      detail = { text: `${who}${extra.length ? `: ${extra.join('; ')}` : ''}.`, link };
    } else if (group === 'bundle') {
      const b = bundles.find((x) => x.id === log.entityId);
      const link = b ? { href: `/admin/productos/combos/${b.id}`, label: b.name } : undefined;
      const extra: string[] = [];
      if (log.action === 'bundle.update') {
        // Los registros viejos no traen nombre, descripción ni destacado: solo se mencionan si vienen.
        if (typeof before.name === 'string' && typeof after.name === 'string' && before.name !== after.name) extra.push(`nombre: de ${quote(before.name)} a ${quote(after.name)}`);
        const priceChanged = typeof after.price === 'number' && typeof before.price === 'number' && before.price !== after.price;
        if (priceChanged) extra.push(`precio: de ${formatCOP(before.price as number)} a ${formatCOP(after.price as number)}`);
        if (before.size !== after.size && after.size) extra.push(`de ${str(before.size)} a ${str(after.size)} unidades`);
        if (typeof before.description === 'string' && typeof after.description === 'string' && before.description !== after.description) extra.push(after.description.trim() ? 'cambió la descripción' : 'quitó la descripción');
        if (typeof before.featured === 'boolean' && typeof after.featured === 'boolean' && before.featured !== after.featured) extra.push(after.featured ? 'quedó destacado en el inicio' : 'dejó de estar destacado');
        if (before.active !== after.active) extra.push(after.active ? 'quedó activo' : 'quedó inactivo');
        if (!extra.length && typeof after.price === 'number') extra.push(`precio ${formatCOP(after.price)}`);
      }
      const who = link ? `Combo ${LINK_MARK}` : `Combo ${after.name ? quote(str(after.name)) : 'que ya no existe'}`;
      detail = { text: `${who}${extra.length ? `: ${extra.join('; ')}` : ''}.`, link };
    } else if (log.action === 'stock.adjust') {
      const v = variants.find((x) => x.id === log.entityId);
      const link = v ? { href: `/admin/productos/${v.productId}`, label: `${v.product} (${v.name})` } : undefined;
      const note = str(after.note);
      detail = { text: `${link ? LINK_MARK : 'Un producto que ya no existe'}: de ${str(before.stock)} a ${str(after.stock)} unidades.${note ? ` Nota: “${note}”.` : ''}`, link };
    } else if (log.action === 'delivery.save') {
      const parts: string[] = [];
      if (typeof after.fee === 'number') parts.push(before.fee !== after.fee && typeof before.fee === 'number' ? `el domicilio pasó de ${formatCOP(before.fee)} a ${formatCOP(after.fee)}` : `domicilio a ${formatCOP(after.fee)}`);
      if (Array.isArray(after.cities)) parts.push(after.cities.length === 1 ? '1 municipio' : `${after.cities.length} municipios`);
      detail = { text: parts.length ? `${parts.join(', ')}.`.replace(/^./, (c) => c.toUpperCase()) : '', link: { href: '/admin/entregas', label: 'Ver las tarifas' } };
    } else if (log.action === 'user.role') {
      const u = users.find((x) => x.id === log.entityId);
      detail = { text: `${u?.name ?? 'Una cuenta'}: de ${quote(roleLabel[str(before.role)] ?? str(before.role))} a ${quote(roleLabel[str(after.role)] ?? str(after.role))}.` };
    } else if (log.action === 'user.disable' || log.action === 'user.enable') {
      const u = users.find((x) => x.id === log.entityId);
      detail = { text: u ? `${u.name}.` : '' };
    } else if (log.action === 'invitation.create' || log.action === 'invitation.accept') {
      detail = { text: `${str(after.email)}${after.role ? `, como ${quote(roleLabel[str(after.role)] ?? str(after.role))}` : ''}.` };
    } else if (log.action.startsWith('telegram.chat_') && (before.title || after.title)) {
      detail = { text: `Chat ${quote(str(before.title || after.title))}.` };
    } else if (log.action === 'site.publish' || log.action === 'site.publish_failed') {
      detail = { text: str(after.message) };
    } else if (actionLabel[log.action]) {
      // Acciones conocidas que no necesitan más explicación (entrar, salir, cambiar la contraseña…).
      detail = { text: '' };
    }
    details.set(log.id, detail ?? { text: fallback(log) });
  }
  return details;
}

// "Lata 330 ml: 12000" → "Lata 330 ml $ 12.000".
function priceText(entry: string) {
  const m = entry.match(/^(.*): (\d+)$/);
  return m ? `${m[1]} ${formatCOP(Number(m[2]))}` : entry;
}
