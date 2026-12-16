import { ActionError, defineAction } from 'astro:actions';
import { z } from 'astro/zod';
import { eq, ne } from 'drizzle-orm';
import { db, schema } from '../db';
import { audit } from '../lib/audit';
import { getDelivery, QUINDIO, saveDelivery } from '../lib/delivery';
import { CatalogError, createProduct, markCatalogChanged, productInput, saveProduct, slugSchema } from '../lib/catalog';
import { moveStock, OutOfStockError } from '../lib/inventory';
import { ipOf, requireUser } from './shared';

export const catalog = {
  createProduct: defineAction({
    accept: 'form',
    input: z.object({ type: z.enum(['drink', 'ebook']), name: z.string().trim().min(1, 'Escribe el nombre').max(80) }),
    handler: async ({ type, name }, ctx) => {
      const me = requireUser(ctx, 'productos');
      const id = await createProduct(type, name);
      await audit({ userId: me.id, action: 'product.create', entity: 'product', entityId: id, after: { type, name }, ip: ipOf(ctx) });
      return { id };
    },
  }),

  saveProduct: defineAction({
    accept: 'json',
    input: productInput,
    handler: async (input, ctx) => {
      const me = requireUser(ctx, 'productos');
      try {
        const { before } = await saveProduct(input, me.id);
        const changed = (['name', 'slug', 'status'] as const).filter((k) => before[k] !== input[k]);
        await audit({
          userId: me.id,
          action: 'product.update',
          entity: 'product',
          entityId: input.id,
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: { ...Object.fromEntries(changed.map((k) => [k, input[k]])), prices: input.variants.map((v) => `${v.name}: ${v.price}`) },
          ip: ipOf(ctx),
        });
      } catch (err) {
        if (err instanceof CatalogError) throw new ActionError({ code: 'BAD_REQUEST', message: err.message });
        if (err instanceof OutOfStockError) throw new ActionError({ code: 'CONFLICT', message: 'Las unidades cambiaron mientras editabas (entró una venta). Recarga la página y vuelve a intentarlo.' });
        throw err;
      }
    },
  }),

  createBundle: defineAction({
    accept: 'form',
    input: z.object({ name: z.string().trim().min(1).max(80) }),
    handler: async ({ name }, ctx) => {
      const me = requireUser(ctx, 'productos');
      // Slug limpio a partir del nombre ("caja-de-cafes"), numerado solo si ya existe.
      const base = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'combo';
      let slug = base;
      for (let n = 2; await db.query.bundle.findFirst({ where: eq(schema.bundle.slug, slug) }); n++) slug = `${base}-${n}`;
      const [row] = await db.insert(schema.bundle).values({ name, slug, size: 6, price: 1, active: false }).returning({ id: schema.bundle.id });
      await audit({ userId: me.id, action: 'bundle.create', entity: 'bundle', entityId: row.id, after: { name }, ip: ipOf(ctx) });
      return { id: row.id };
    },
  }),

  saveBundle: defineAction({
    accept: 'json',
    input: z.object({
      id: z.uuid(),
      name: z.string().trim().min(1, 'Escribe el nombre').max(80),
      slug: slugSchema,
      description: z.string().trim().max(500),
      size: z.coerce.number().int().min(2, 'Mínimo 2 unidades').max(48),
      pricing: z.enum(['fixed', 'per_item']),
      // En "fixed" es el precio de la caja; en "per_item" se calcula solo (no se usa lo que llegue).
      price: z.coerce.number().int().min(0).max(100_000_000),
      active: z.boolean(),
      featured: z.boolean(),
      sortOrder: z.coerce.number().int().min(0).max(9999),
      imageAlt: z.string().trim().max(240).default(''),
      imageFocus: z.string().regex(/^\d{1,3}% \d{1,3}%$/).default('50% 50%'),
      variants: z
        .array(z.object({ variantId: z.uuid(), unitPrice: z.coerce.number().int().positive('El precio por sabor debe ser mayor a 0').max(10_000_000).nullable().optional() }))
        .max(100),
    }),
    handler: async (input, ctx) => {
      const me = requireUser(ctx, 'productos');
      if (input.active && input.variants.length === 0) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Elige al menos un sabor para poder activarlo.' });
      }
      let price = input.price;
      if (input.pricing === 'per_item') {
        const missing = input.variants.some((v) => !v.unitPrice);
        if (missing) throw new ActionError({ code: 'BAD_REQUEST', message: 'Ponle precio en combo a cada sabor elegido.' });
        // "Desde": la caja más barata posible, todo del sabor de menor precio.
        price = input.variants.length ? input.size * Math.min(...input.variants.map((v) => v.unitPrice!)) : 1;
      } else if (price <= 0) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Escribe el precio de la caja.' });
      }
      const clash = await db.query.bundle.findFirst({ where: eq(schema.bundle.slug, input.slug) });
      if (clash && clash.id !== input.id) throw new ActionError({ code: 'BAD_REQUEST', message: `La dirección en la web “${input.slug}” ya la usa otro combo. Escribe una distinta.` });
      const before = await db.query.bundle.findFirst({ where: eq(schema.bundle.id, input.id) });
      if (!before) throw new ActionError({ code: 'NOT_FOUND' });
      await db.transaction(async (tx) => {
        const { variants, id, price: _ignored, ...fields } = input;
        // Solo un combo destacado en el inicio: marcar uno desmarca los demás.
        if (fields.featured) await tx.update(schema.bundle).set({ featured: false }).where(ne(schema.bundle.id, id));
        await tx.update(schema.bundle).set({ ...fields, price, updatedAt: new Date() }).where(eq(schema.bundle.id, id));
        await tx.delete(schema.bundleVariant).where(eq(schema.bundleVariant.bundleId, id));
        if (variants.length) {
          await tx.insert(schema.bundleVariant).values(
            variants.map((v) => ({ bundleId: id, variantId: v.variantId, unitPrice: input.pricing === 'per_item' ? v.unitPrice! : null })),
          );
        }
      });
      await markCatalogChanged();
      await audit({
        userId: me.id,
        action: 'bundle.update',
        entity: 'bundle',
        entityId: input.id,
        before: { name: before.name, description: before.description, featured: before.featured, price: before.price, size: before.size, active: before.active, pricing: before.pricing },
        after: {
          name: input.name,
          description: input.description,
          featured: input.featured,
          price,
          size: input.size,
          active: input.active,
          pricing: input.pricing,
          ...(input.pricing === 'per_item' ? { prices: input.variants.map((v) => v.unitPrice) } : {}),
        },
        ip: ipOf(ctx),
      });
    },
  }),

  adjustStock: defineAction({
    accept: 'form',
    input: z.object({
      variantId: z.uuid(),
      mode: z.enum(['restock', 'shrink', 'set']),
      quantity: z.coerce.number().int().min(0, 'La cantidad no puede ser negativa').max(1_000_000),
      note: z.string().trim().max(200).optional(),
    }),
    handler: async ({ variantId, mode, quantity, note }, ctx) => {
      const me = requireUser(ctx, 'inventario');
      const v = await db.query.variant.findFirst({ where: eq(schema.variant.id, variantId) });
      if (!v || !v.trackStock) throw new ActionError({ code: 'NOT_FOUND', message: 'Esa variante no lleva inventario.' });
      const product = await db.query.product.findFirst({ where: eq(schema.product.id, v.productId), columns: { name: true } });
      // name y before: para que la pantalla diga qué producto cambió y cuánto había.
      const name = `${product?.name ?? 'Producto'} (${v.name})`;
      const delta = mode === 'restock' ? quantity : mode === 'shrink' ? -quantity : quantity - v.stock;
      if (delta === 0) return { stock: v.stock, before: v.stock, name };
      try {
        const stock = await moveStock(db, { variantId, delta, reason: mode === 'set' ? 'adjust' : mode, note, userId: me.id });
        await audit({ userId: me.id, action: 'stock.adjust', entity: 'variant', entityId: variantId, before: { stock: v.stock }, after: { stock, note }, ip: ipOf(ctx) });
        return { stock, before: v.stock, name };
      } catch (err) {
        if (err instanceof OutOfStockError) throw new ActionError({ code: 'BAD_REQUEST', message: `Solo hay ${v.stock} disponibles de ${name}: no se pueden restar ${quantity}.` });
        throw err;
      }
    },
  }),

  saveDelivery: defineAction({
    accept: 'form',
    input: z.object({
      fee: z.coerce.number({ error: 'Escribe el valor del domicilio' }).int('Sin decimales').min(0, 'No puede ser negativo').max(1_000_000),
      // Arreglo simple: así Astro lee todas las casillas marcadas (getAll).
      cities: z.array(z.enum(QUINDIO)).default([]),
      // Opcional: Astro manda un campo vacío como undefined solo si el esquema es optional (con default llega null).
      note: z.string().trim().max(200).optional(),
    }),
    handler: async ({ note, ...rest }, ctx) => {
      const me = requireUser(ctx, 'productos');
      const input = { ...rest, note: note ?? '' };
      if (input.cities.length === 0) throw new ActionError({ code: 'BAD_REQUEST', message: 'Elige al menos un municipio.' });
      const before = await getDelivery();
      await saveDelivery(input);
      await markCatalogChanged();
      await audit({ userId: me.id, action: 'delivery.save', entity: 'setting', entityId: 'delivery', before, after: input, ip: ipOf(ctx) });
    },
  }),
};
