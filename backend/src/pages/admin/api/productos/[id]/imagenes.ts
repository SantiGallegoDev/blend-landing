import type { APIRoute } from 'astro';
import { eq, max } from 'drizzle-orm';
import { db, schema } from '../../../../../db';
import type { ImageRole } from '../../../../../db/schema';
import { audit } from '../../../../../lib/audit';
import { markCatalogChanged } from '../../../../../lib/catalog';
import { can } from '../../../../../lib/guard';
import { clientIp } from '../../../../../lib/ip';
import { adminMediaUrl } from '../../../../../lib/media';
import { isUuid } from '../../../../../lib/params';
import { deleteFile } from '../../../../../lib/storage';
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_UPLOAD, UploadError, prepareImage, saveImage, type PreparedImage } from '../../../../../lib/uploads';

// Sube una o más fotos a un producto. Quedan con rol "galería" (o "tarjeta" si es la primera).
// Primero se revisan todas: si una no sirve no se guarda ninguna, para que nunca quede "la mitad".
export const POST: APIRoute = async ({ params, request, locals }) => {
  const user = locals.user;
  if (!user || !can(user.role, 'productos')) return Response.json({ error: 'Sin permiso.' }, { status: 403 });
  const product = isUuid(params.id) ? await db.query.product.findFirst({ where: eq(schema.product.id, params.id) }) : undefined;
  if (!product) return Response.json({ error: 'El producto no existe.' }, { status: 404 });

  const form = await request.formData();
  const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return Response.json({ error: 'No llegó ninguna foto.' }, { status: 400 });
  if (files.length > MAX_IMAGES_PER_UPLOAD) return Response.json({ error: `Sube máximo ${MAX_IMAGES_PER_UPLOAD} fotos a la vez.` }, { status: 400 });

  const none = files.length > 1 ? ' No se subió ninguna foto: quita esa o cámbiala y súbelas de nuevo.' : '';
  const big = files.find((f) => f.size > MAX_IMAGE_BYTES);
  if (big) return Response.json({ error: `«${big.name}» pesa más de 20 MB.${none}` }, { status: 413 });

  const ready: PreparedImage[] = [];
  for (const file of files) {
    try {
      ready.push(await prepareImage(new Uint8Array(await file.arrayBuffer())));
    } catch (err) {
      const why = err instanceof UploadError ? err.message : 'no se pudo procesar.';
      return Response.json({ error: `«${file.name}» ${why}${none}` }, { status: 400 });
    }
  }

  const [{ value: last }] = await db.select({ value: max(schema.productImage.sortOrder) }).from(schema.productImage).where(eq(schema.productImage.productId, product.id));
  const hasImages = last !== null;
  let order = (last ?? -1) + 1;
  const created: (typeof schema.productImage.$inferSelect & { url: string })[] = [];
  for (const img of ready) {
    let key: string | undefined;
    try {
      const stored = await saveImage(img);
      key = stored.key;
      const role: ImageRole = !hasImages && created.length === 0 ? (product.type === 'ebook' ? 'cover' : 'card') : 'gallery';
      const [row] = await db
        .insert(schema.productImage)
        .values({ productId: product.id, key: stored.key, width: stored.width, height: stored.height, role, fit: stored.hasAlpha ? 'contain' : 'cover', sortOrder: order++ })
        .returning();
      created.push({ ...row, url: adminMediaUrl(row.key) });
    } catch (err) {
      console.error('[fotos] no se pudo guardar una foto', err);
      if (key) await deleteFile(key).catch(() => {});
      break;
    }
  }

  if (!created.length) return Response.json({ error: 'No se pudieron guardar las fotos. Inténtalo de nuevo en un momento.' }, { status: 500 });

  // Lo que sí quedó guardado se cuenta siempre: marca cambios por publicar y queda en el registro.
  const missing = ready.length - created.length;
  await markCatalogChanged();
  await audit({
    userId: user.id,
    action: 'product.images_upload',
    entity: 'product',
    entityId: product.id,
    after: missing ? { count: created.length, failed: missing } : { count: created.length },
    ip: clientIp(request),
  });
  const warning = missing ? `Se guardaron ${created.length} de ${ready.length} fotos. Sube de nuevo las que faltan.` : undefined;
  return Response.json({ images: created, warning });
};
