import { ActionError, defineAction } from 'astro:actions';
import { z } from 'astro/zod';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { fulfillmentEnum } from '../db/schema';
import { audit } from '../lib/audit';
import { queueEmail } from '../lib/emails';
import { ebookLinksEmail } from '../lib/email-templates';
import { formatCOP, fulfillmentLabel, fulfillmentSteps, orderStatusLabel } from '../lib/format';
import { moveStock } from '../lib/inventory';
import { cancelOrder, MercadoPagoError, refundOrder } from '../lib/mercadopago';
import { isCharged, missingStock } from '../lib/order-views';
import { createDownloadLinks, DOWNLOAD_DAYS, DOWNLOAD_LIMIT, orderNumber, setStatus, syncFromMercadoPago } from '../lib/orders';
import { ipOf, requireUser } from './shared';

const orderId = z.object({ orderId: z.uuid() });

async function load(id: string) {
  const o = await db.query.order.findFirst({ where: eq(schema.order.id, id) });
  if (!o) throw new ActionError({ code: 'NOT_FOUND', message: 'El pedido no existe.' });
  return o;
}

// Un pedido cobrado no se cancela: la plata ya entró y hay que devolverla.
const CHARGED = 'Este pedido ya fue cobrado: no se cancela, se reembolsa.';
const MP_DOWN = 'Mercado Pago no respondió. Inténtalo de nuevo en un momento.';
const listOf = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`);

// Cada acción devuelve `message`: lo que pasó, en una frase, para mostrarlo en la pantalla en vez de un "Listo".
export const orders = {
  setFulfillment: defineAction({
    accept: 'form',
    input: orderId.extend({ fulfillment: z.enum(fulfillmentEnum.enumValues.filter((f) => f !== 'not_required') as [string, ...string[]]) }),
    handler: async ({ orderId, fulfillment }, ctx) => {
      const me = requireUser(ctx, 'pedidos');
      const o = await load(orderId);
      const n = orderNumber(o.number);
      if (!o.hasPhysical) throw new ActionError({ code: 'BAD_REQUEST', message: 'Este pedido no tiene entrega física.' });
      if (o.status !== 'paid' && fulfillment !== 'canceled') throw new ActionError({ code: 'BAD_REQUEST', message: 'Solo se despachan pedidos pagados.' });
      // Un segundo toque sobre el mismo estado no repite el registro.
      if (o.fulfillment === fulfillment) return { message: `${n} ya estaba en «${fulfillmentLabel[fulfillment]}».` };
      const steps: readonly string[] = fulfillmentSteps;
      const back = steps.includes(fulfillment) && steps.includes(o.fulfillment) && steps.indexOf(fulfillment) < steps.indexOf(o.fulfillment);
      await db.update(schema.order).set({ fulfillment: fulfillment as never, updatedAt: new Date() }).where(eq(schema.order.id, orderId));
      await db.insert(schema.orderEvent).values({
        orderId,
        type: 'fulfillment',
        message: back ? `Se devolvió a «${fulfillmentLabel[fulfillment]}» (estaba en «${fulfillmentLabel[o.fulfillment]}»)` : fulfillmentLabel[fulfillment],
        userId: me.id,
      });
      await audit({ userId: me.id, action: 'order.fulfillment', entity: 'order', entityId: orderId, before: { fulfillment: o.fulfillment }, after: { fulfillment }, ip: ipOf(ctx) });
      return { message: back ? `${n} volvió a «${fulfillmentLabel[fulfillment]}».` : `${n} pasó a «${fulfillmentLabel[fulfillment]}».` };
    },
  }),

  addNote: defineAction({
    accept: 'form',
    input: orderId.extend({ note: z.string().trim().min(1, 'Escribe la nota').max(1000) }),
    handler: async ({ orderId, note }, ctx) => {
      const me = requireUser(ctx, 'pedidos');
      await load(orderId);
      await db.insert(schema.orderEvent).values({ orderId, type: 'note', message: note, userId: me.id });
      return { message: 'Nota agregada al historial.' };
    },
  }),

  // Vuelve a preguntar a Mercado Pago por el pago y aplica lo que diga. Sirve cuando un aviso no llegó
  // y para confirmar un pedido en revisión después de reponer el producto que faltaba.
  sync: defineAction({
    accept: 'form',
    input: orderId,
    handler: async ({ orderId }, ctx) => {
      const me = requireUser(ctx, 'pedidos');
      const o = await load(orderId);
      if (!o.mpOrderId) throw new ActionError({ code: 'BAD_REQUEST', message: 'Este pedido no llegó a abrir un pago en Mercado Pago.' });
      try {
        const r = await syncFromMercadoPago(o.mpOrderId);
        if (!r.ok) throw new ActionError({ code: 'CONFLICT', message: r.message });
      } catch (err) {
        if (err instanceof MercadoPagoError) throw new ActionError({ code: 'BAD_GATEWAY', message: MP_DOWN });
        throw err;
      }
      const now = await load(orderId);
      if (now.status === 'attention') {
        // Sigue cobrado y sin confirmar: se dice qué falta para que no parezca que el botón no hizo nada.
        const missing = await missingStock(now);
        throw new ActionError({
          code: 'CONFLICT',
          message: missing.length
            ? `Todavía no hay unidades suficientes de ${listOf(missing)}. Cárgalas en Inventario y vuelve a intentarlo, o reembolsa el pedido.`
            : 'El pedido sigue en revisión: todavía no se puede confirmar. Si no se puede completar, reembólsalo.',
        });
      }
      if (now.status === o.status) return { message: `Sin cambios: en Mercado Pago el pedido sigue «${orderStatusLabel[now.status]}».` };
      if (now.status === 'paid') {
        if (o.status === 'attention') await audit({ userId: me.id, action: 'order.confirm', entity: 'order', entityId: orderId, ip: ipOf(ctx) });
        return { message: now.hasPhysical ? `Pedido ${orderNumber(now.number)} confirmado: quedó pagado y listo para preparar.` : `Pedido ${orderNumber(now.number)} confirmado: quedó pagado y los e-books se enviaron por correo.` };
      }
      return { message: `El pedido pasó a «${orderStatusLabel[now.status]}».` };
    },
  }),

  // Cancela un pedido sin pagar: anula el cobro en Mercado Pago y devuelve el stock apartado.
  cancel: defineAction({
    accept: 'form',
    input: orderId,
    handler: async ({ orderId }, ctx) => {
      const me = requireUser(ctx, 'pedidos');
      const o = await load(orderId);
      if (!['pending', 'processing', 'attention', 'failed'].includes(o.status)) {
        throw new ActionError({ code: 'BAD_REQUEST', message: o.status === 'paid' ? CHARGED : 'Este pedido ya está cerrado.' });
      }
      // Un pedido en revisión ya tiene el pago acreditado: ese se reembolsa, no se cancela.
      if (isCharged(o)) throw new ActionError({ code: 'BAD_REQUEST', message: CHARGED });
      if (o.mpOrderId && o.status !== 'failed') await cancelOrder(o.mpOrderId).catch(() => {});
      await setStatus(orderId, 'canceled', `Cancelado desde el panel por ${me.name}`, { userId: me.id });
      await audit({ userId: me.id, action: 'order.cancel', entity: 'order', entityId: orderId, ip: ipOf(ctx) });
      return { message: `Pedido ${orderNumber(o.number)} cancelado.${o.stockState === 'reserved' ? ' Las unidades que tenía apartadas volvieron al inventario.' : ''}` };
    },
  }),

  refund: defineAction({
    accept: 'form',
    input: orderId.extend({ restock: z.preprocess((v) => v === 'on' || v === 'true', z.boolean()) }),
    handler: async ({ orderId, restock }, ctx) => {
      const me = requireUser(ctx, 'reembolsos');
      const o = await load(orderId);
      if (!['paid', 'attention'].includes(o.status) || !o.mpOrderId) throw new ActionError({ code: 'BAD_REQUEST', message: 'Solo se reembolsan pedidos pagados con Mercado Pago.' });
      try {
        const mp = await refundOrder(o.mpOrderId);
        await setStatus(orderId, 'refunded', `Reembolso total solicitado por ${me.name}`, { mp, userId: me.id });
      } catch (err) {
        if (err instanceof MercadoPagoError) {
          throw new ActionError({
            code: 'BAD_GATEWAY',
            message: `Mercado Pago no aceptó el reembolso (código ${err.status}): el pedido sigue igual. Inténtalo de nuevo en unos minutos; si sigue fallando, hazlo desde la cuenta de Mercado Pago.`,
          });
        }
        throw err;
      }
      // Devolver al inventario solo si el producto volvió en buen estado (o nunca salió).
      const restocked = restock && o.stockState === 'sold';
      if (restocked) {
        for (const l of o.stockLines) await moveStock(db, { variantId: l.variantId, delta: l.qty, reason: 'return', orderId, userId: me.id, note: `Reembolso ${orderNumber(o.number)}` });
        await db.update(schema.order).set({ stockState: 'released' }).where(eq(schema.order.id, orderId));
      }
      await audit({ userId: me.id, action: 'order.refund', entity: 'order', entityId: orderId, after: { total: o.total, restock }, ip: ipOf(ctx) });
      return {
        message:
          `Se pidió a Mercado Pago devolver ${formatCOP(o.total)} a ${o.customerName}. El dinero puede tardar unos días en verse en su medio de pago.` +
          (restocked ? ' Las unidades volvieron al inventario.' : '') +
          ' El cliente no recibe un aviso automático: cuéntale por WhatsApp.',
      };
    },
  }),

  resendDownloads: defineAction({
    accept: 'form',
    input: orderId,
    handler: async ({ orderId }, ctx) => {
      const me = requireUser(ctx, 'pedidos');
      const o = await load(orderId);
      if (o.status !== 'paid' || !o.hasDigital) throw new ActionError({ code: 'BAD_REQUEST', message: 'Solo para pedidos pagados con e-books.' });
      const links = await createDownloadLinks(orderId);
      const mail = ebookLinksEmail({ number: orderNumber(o.number), customerName: o.customerName }, links, { limit: DOWNLOAD_LIMIT, days: DOWNLOAD_DAYS });
      await queueEmail({ orderId, kind: 'ebook_resend', to: o.email, subject: mail.subject, body: mail.text, html: mail.html });
      await db.insert(schema.orderEvent).values({ orderId, type: 'downloads', message: 'Enlaces de descarga reenviados', userId: me.id });
      await audit({ userId: me.id, action: 'order.resend_downloads', entity: 'order', entityId: orderId, ip: ipOf(ctx) });
      return { message: `Enlaces nuevos enviados a ${o.email}. Los anteriores ya no funcionan.` };
    },
  }),
};
