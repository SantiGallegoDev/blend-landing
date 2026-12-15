// "Publicar en la web": dispara un build de Vercel para que la web tome el catálogo nuevo.
import { inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';

export async function publishState() {
  const rows = await db.select().from(schema.setting).where(inArray(schema.setting.key, ['catalog_changed_at', 'published_at']));
  const get = (k: string) => rows.find((r) => r.key === k)?.value as string | undefined;
  const changed = get('catalog_changed_at');
  const published = get('published_at');
  return { changed, published, pending: !!changed && (!published || changed > published), configured: !!env.VERCEL_DEPLOY_HOOK_URL };
}

const PUBLISHING = 'Publicando: la web se actualiza en 1 o 2 minutos.';
const NOT_CONFIGURED = 'Falta configurar VERCEL_DEPLOY_HOOK_URL en Railway para publicar desde aquí.';
const vercelFailed = (status: number | string) => `Vercel respondió ${status}. Inténtalo de nuevo en un momento.`;

// status: lo que respondió Vercel cuando falló (sin status = falta configurar el gancho).
export type PublishResult = { ok: boolean; message: string; status?: number };

// Lo que viaja en la dirección al volver de publicar: solo un resultado y, si falló, el código de Vercel.
export const publishQuery = (r: PublishResult) => (r.ok ? 'publicado=1' : r.status ? `publicado=0&estado=${r.status}` : 'publicado=0&motivo=config');

// Aviso superior del panel. El texto sale de aquí, nunca de la dirección: así un enlace armado
// por otra persona no puede hacer que el panel muestre un mensaje inventado.
export function publishFlash(params: URLSearchParams): { ok: boolean; message: string } | null {
  const flag = params.get('publicado');
  if (flag === '1') return { ok: true, message: PUBLISHING };
  if (flag !== '0') return null;
  if (params.get('motivo') === 'config') return { ok: false, message: NOT_CONFIGURED };
  const status = params.get('estado') ?? '';
  return { ok: false, message: /^\d{3}$/.test(status) ? vercelFailed(status) : 'No se pudo publicar. Inténtalo de nuevo en un momento.' };
}

export async function publishSite(): Promise<PublishResult> {
  if (!env.VERCEL_DEPLOY_HOOK_URL) {
    return { ok: false, message: NOT_CONFIGURED };
  }
  const res = await fetch(env.VERCEL_DEPLOY_HOOK_URL, { method: 'POST' });
  if (!res.ok) return { ok: false, message: vercelFailed(res.status), status: res.status };
  const now = new Date().toISOString();
  await db
    .insert(schema.setting)
    .values({ key: 'published_at', value: now })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value: now, updatedAt: new Date() } });
  return { ok: true, message: PUBLISHING };
}
