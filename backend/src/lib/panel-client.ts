// Ayudas del navegador para lo que el panel manda por debajo (guardar, subir archivos).
// Si la sesión se cerró, el servidor responde 401 (o redirige al inicio de sesión): eso nunca debe
// mostrarse como "Guardado" o "Fotos subidas".
import { SESSION_CLOSED } from './session-message';

export { SESSION_CLOSED };
export const NETWORK_ERROR = 'No se pudo conectar. Revisa tu internet e inténtalo de nuevo.';

export class SessionClosedError extends Error {
  constructor() {
    super(SESSION_CLOSED);
    this.name = 'SessionClosedError';
  }
}

type Json = Record<string, any>;

// Lee la respuesta de una petición del panel. Sesión cerrada: redirigida, 401 o una página en vez de datos.
export async function readPanelResponse(res: Response, fallback: string): Promise<{ ok: boolean; body: Json }> {
  if (res.redirected || res.status === 401) throw new SessionClosedError();
  // "Hecho, sin nada que devolver" (por ejemplo, al quitar una foto).
  if (res.status === 204) return { ok: true, body: {} };
  const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
  if (!isJson) {
    if (res.ok) throw new SessionClosedError();
    return { ok: false, body: { error: fallback } };
  }
  const body = (await res.json().catch(() => null)) as Json | null;
  if (!body) return { ok: false, body: { error: fallback } };
  return { ok: res.ok, body: res.ok || body.error ? body : { ...body, error: fallback } };
}

// fetch del panel: devuelve los datos, o lanza SessionClosedError / Error con un mensaje para mostrar.
export async function panelFetch(url: string, init: RequestInit, fallback: string): Promise<{ ok: boolean; body: Json }> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error(NETWORK_ERROR);
  }
  return readPanelResponse(res, fallback);
}

// Lo mismo para subidas con barra de progreso (XMLHttpRequest).
export function readPanelXhr(xhr: XMLHttpRequest, requested: string, fallback: string): { ok: boolean; body: Json } {
  // El navegador sigue las redirecciones solo: si la respuesta viene de otra dirección, fue al inicio de sesión.
  const asked = new URL(requested, location.href).pathname;
  const redirected = !!xhr.responseURL && new URL(xhr.responseURL).pathname !== asked;
  const type = xhr.getResponseHeader('content-type') ?? '';
  if (xhr.status === 401 || redirected) throw new SessionClosedError();
  if (!type.includes('application/json')) {
    if (xhr.status >= 200 && xhr.status < 400) throw new SessionClosedError();
    return { ok: false, body: { error: fallback } };
  }
  let body: Json | null = null;
  try {
    body = JSON.parse(xhr.responseText || 'null');
  } catch {
    body = null;
  }
  const ok = xhr.status >= 200 && xhr.status < 300;
  if (!body) return { ok: false, body: { error: fallback } };
  return { ok, body: ok || body.error ? body : { ...body, error: fallback } };
}

// Resultado de una acción de Astro llamada desde el navegador.
type ActionResult<T> = { data?: T; error?: { code?: string; status?: number; message?: string } & Json };

// Ejecuta una acción y traduce "sin sesión" a SessionClosedError (también si llegó una página en vez de datos).
export async function runAction<T>(call: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  let result: ActionResult<T>;
  try {
    result = await call();
  } catch (err) {
    // Sin conexión (fetch falla con TypeError) no es lo mismo que sin sesión.
    if (!navigator.onLine || err instanceof TypeError) throw new Error(NETWORK_ERROR);
    // La respuesta no era de una acción: casi siempre, la página de inicio de sesión.
    throw new SessionClosedError();
  }
  if (result.error && (result.error.code === 'UNAUTHORIZED' || result.error.status === 401)) throw new SessionClosedError();
  return result;
}

// Pinta el aviso de sesión cerrada con el enlace para entrar. Se abre en otra pestaña para no perder lo escrito.
export function showSessionClosed(box: HTMLElement) {
  const link = document.createElement('a');
  link.href = `/admin/login?next=${encodeURIComponent(location.pathname)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'Entrar de nuevo';
  const hint = document.createElement('span');
  hint.textContent = ' (se abre en otra pestaña; al entrar, vuelve a esta y guarda).';
  box.replaceChildren(`${SESSION_CLOSED} `, link, hint);
  box.hidden = false;
}

// Muestra en `box` el error de una petición del panel: sesión cerrada (con enlace) o el mensaje que traiga.
export function showPanelError(box: HTMLElement, err: unknown, fallback: string) {
  if (err instanceof SessionClosedError) return showSessionClosed(box);
  box.textContent = err instanceof Error && err.message ? err.message : fallback;
  box.hidden = false;
}
