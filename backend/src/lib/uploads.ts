// Procesa lo que se sube desde el panel antes de guardarlo.
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { putFile } from './storage';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_BYTES = 150 * 1024 * 1024;
// Fotos que se aceptan en una sola subida: todas se preparan en memoria antes de guardar la primera.
export const MAX_IMAGES_PER_UPLOAD = 12;
const MAX_SIDE = 2800;

// Error con un mensaje que se le puede mostrar tal cual a quien usa el panel.
export class UploadError extends Error {}

export const BAD_IMAGE = 'no se pudo leer: el archivo está dañado o no es una foto. Usa JPG, PNG, WebP o AVIF.';
export const BAD_IMAGE_FORMAT = 'tiene un formato que no se acepta. Usa JPG, PNG, WebP o AVIF.';
export const STORAGE_FAILED = 'No se pudo guardar el archivo. Inténtalo de nuevo en un momento.';

export type PreparedImage = { data: Buffer; ext: 'png' | 'webp'; type: string; width: number; height: number; hasAlpha: boolean };

// Primer paso: comprueba que sea una foto y la re-codifica en memoria (todavía no guarda nada).
// Corrige la orientación, quita metadatos (GPS, cámara) y limita el tamaño. Las que tienen
// transparencia (recortes de lata) quedan en PNG; el resto en WebP de alta calidad.
// La web vuelve a optimizarla en su build (AVIF/WebP por tamaño).
export async function prepareImage(input: Uint8Array): Promise<PreparedImage> {
  try {
    const img = sharp(input, { failOn: 'error' }).rotate();
    const meta = await img.metadata();
    if (!meta.format || !['jpeg', 'png', 'webp', 'avif', 'heif', 'tiff'].includes(meta.format)) throw new UploadError(BAD_IMAGE_FORMAT);
    const resized = img.resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
    const alpha = meta.hasAlpha ?? false;
    const { data, info } = alpha
      ? await resized.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
      : await resized.webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
    return { data, ext: alpha ? 'png' : 'webp', type: alpha ? 'image/png' : 'image/webp', width: info.width, height: info.height, hasAlpha: alpha };
  } catch (err) {
    if (err instanceof UploadError) throw err;
    // El detalle de la librería (en inglés) no le sirve a quien sube la foto.
    throw new UploadError(BAD_IMAGE);
  }
}

// Segundo paso: guarda una foto ya preparada.
export async function saveImage(img: PreparedImage) {
  const key = `media/${randomUUID()}.${img.ext}`;
  await putFile(key, img.data, img.type);
  return { key, width: img.width, height: img.height, hasAlpha: img.hasAlpha };
}

export async function storePdf(input: Uint8Array) {
  // Firma de archivo PDF: "%PDF-" al inicio.
  if (Buffer.from(input.subarray(0, 5)).toString('latin1') !== '%PDF-') {
    throw new UploadError('El archivo no es un PDF válido.');
  }
  const key = `private/ebooks/${randomUUID()}.pdf`;
  await putFile(key, input, 'application/pdf');
  return { key, size: input.byteLength };
}

// Los dos pasos seguidos, para cuando es una sola foto.
export async function storeImage(input: Uint8Array) {
  return saveImage(await prepareImage(input));
}
