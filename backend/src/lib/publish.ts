// "Publicar cambios": pide una versión nueva de la web para que tome el catálogo que se guardó en el panel.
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

// Los mensajes hablan de "la web", no del proveedor: quien publica no tiene por qué saber dónde está alojada.
const PUBLISHING = 'Publicando: la web se actualiza en 1 o 2 minutos.';
const NOT_CONFIGURED = 'Todavía no se puede publicar desde el panel: falta conectarlo con la web. Avísale a quien administra el sitio.';
export const PUBLISH_FAILED = 'No se pudo publicar: la web no respondió. Tus cambios siguen guardados. Inténtalo de nuevo en un momento.';

// Si la web no contesta en este tiempo se da por fallido, para no dejar el panel esperando.
const PUBLISH_TIMEOUT_MS = 10_000;

// status: lo que respondió el servicio de la web cuando falló. reason: por qué falló cuando no hubo respuesta.
export type PublishResult = { ok: boolean; message: string; status?: number; reason?: 'config' | 'network' };

// Lo que viaja en la dirección al volver de publicar: solo el resultado y, si falló, el motivo.
export const publishQuery = (r: PublishResult) =>
  r.ok ? 'publicado=1' : r.status ? `publicado=0&estado=${r.status}` : `publicado=0&motivo=${r.reason === 'network' ? 'red' : 'config'}`;

// Aviso superior del panel. El texto sale de aquí, nunca de la dirección: así un enlace armado
// por otra persona no puede hacer que el panel muestre un mensaje inventado.
export function publishFlash(params: URLSearchParams): { ok: boolean; message: string } | null {
  const flag = params.get('publicado');
  if (flag === '1') return { ok: true, message: PUBLISHING };
  if (flag !== '0') return null;
  if (params.get('motivo') === 'config') return { ok: false, message: NOT_CONFIGURED };
  return { ok: false, message: PUBLISH_FAILED };
}

export async function publishSite(): Promise<PublishResult> {
  if (!env.VERCEL_DEPLOY_HOOK_URL) {
    return { ok: false, message: NOT_CONFIGURED, reason: 'config' };
  }
  let res: Response;
  try {
    res = await fetch(env.VERCEL_DEPLOY_HOOK_URL, { method: 'POST', signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS) });
  } catch (err) {
    // Sin red, sin respuesta o demasiado lenta. No se imprime la dirección: es un secreto.
    console.error('publicar: la web no respondió', err instanceof Error ? err.name : 'error');
    return { ok: false, message: PUBLISH_FAILED, reason: 'network' };
  }
  if (!res.ok) return { ok: false, message: PUBLISH_FAILED, status: res.status };
  const now = new Date().toISOString();
  await db
    .insert(schema.setting)
    .values({ key: 'published_at', value: now })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value: now, updatedAt: new Date() } });
  return { ok: true, message: PUBLISHING };
}
