import type { AstroGlobal } from 'astro';
import type { Role } from '../db/schema';

// Qué puede hacer cada rol. El owner lo puede todo.
const permissions = {
  usuarios: ['owner'],
  actividad: ['owner', 'admin'],
  productos: ['owner', 'admin'],
  inventario: ['owner', 'admin'],
  pedidos: ['owner', 'admin', 'operador'],
  reembolsos: ['owner', 'admin'],
  alertas: ['owner', 'admin'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof permissions;

export function can(role: string | undefined, permission: Permission): boolean {
  return (permissions[permission] as readonly string[]).includes(role ?? '');
}

// En páginas: `const denied = await requirePermission(Astro, 'usuarios'); if (denied) return denied;`
// Responde 403 con la página "No tienes permiso" (con el menú y un botón para volver).
export async function requirePermission(Astro: AstroGlobal, permission: Permission): Promise<Response | null> {
  if (can(Astro.locals.user?.role, permission)) return null;
  return panelPage(Astro, '/admin/sin-permiso', 403, 'No tienes permiso para ver esta página.');
}

// En páginas de detalle, cuando lo que se pidió no existe: 404 con la página "No encontramos esa página".
export function notFoundPage(Astro: AstroGlobal): Promise<Response> {
  return panelPage(Astro, '/admin/no-encontrado', 404, 'No encontramos esa página.');
}

async function panelPage(Astro: AstroGlobal, path: string, status: number, text: string): Promise<Response> {
  // Un formulario ya leído no se puede reenviar a otra página: en ese caso basta el texto.
  if (Astro.request.method !== 'GET' && Astro.request.method !== 'HEAD') return new Response(text, { status });
  return Astro.rewrite(path);
}
