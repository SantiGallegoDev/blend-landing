import type { APIRoute } from 'astro';
import { audit } from '../../lib/audit';
import { can } from '../../lib/guard';
import { clientIp } from '../../lib/ip';
import { PUBLISH_FAILED, publishQuery, publishSite, type PublishResult } from '../../lib/publish';

export const POST: APIRoute = async ({ locals, request, redirect }) => {
  if (!can(locals.user?.role, 'productos')) return new Response('No tienes permiso para publicar.', { status: 403 });
  // Sin Referer (la política es no-referrer): el formulario manda la ruta de vuelta.
  const form = await request.formData().catch(() => null);
  const back = String(form?.get('back') ?? '');
  const target = /^\/admin(\/[\w\-/]*)?$/.test(back) ? back : '/admin';

  // Pase lo que pase, se vuelve al panel con un mensaje y queda el registro del intento.
  let result: PublishResult;
  try {
    result = await publishSite();
  } catch (err) {
    console.error('publicar', err instanceof Error ? err.message : err);
    result = { ok: false, message: PUBLISH_FAILED, reason: 'network' };
  }
  const why = result.ok ? {} : { status: result.status ?? null, reason: result.reason ?? null };
  await audit({ userId: locals.user!.id, action: result.ok ? 'site.publish' : 'site.publish_failed', after: { message: result.message, ...why }, ip: clientIp(request) }).catch((err) =>
    console.error('publicar: no se pudo registrar', err instanceof Error ? err.message : err),
  );
  return redirect(`${target}?${publishQuery(result)}`);
};
