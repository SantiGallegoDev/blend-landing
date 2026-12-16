const dateFmt = new Intl.DateTimeFormat('es-CO', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Bogota' });

export const formatDate = (d: Date | string | null | undefined) => (d ? dateFmt.format(new Date(d)) : '—');

// Antigüedad en palabras: "hace un momento", "hace 20 min", "hace 3 horas", "hace 1 día".
export function timeAgo(d: Date | string | null | undefined, now: number = Date.now()): string {
  if (!d) return '—';
  const minutes = Math.max(0, Math.floor((now - new Date(d).getTime()) / 60_000));
  if (minutes < 2) return 'hace un momento';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  const days = Math.floor(hours / 24);
  return `hace ${days} ${days === 1 ? 'día' : 'días'}`;
}

// Nombres de los roles sin género: sirven para cualquier persona del equipo.
export const roleLabel: Record<string, string> = { owner: 'Cuenta principal', admin: 'Administración', operador: 'Ayudante' };
export const roleHelp: Record<string, string> = {
  owner: 'todo, incluidos los usuarios',
  admin: 'productos, pedidos, inventario y reembolsos',
  operador: 'pedidos y entregas',
};

const cop = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
export const formatCOP = (n: number) => cop.format(n);

export const statusLabel: Record<string, string> = { draft: 'Borrador', active: 'Publicado', archived: 'Archivado' };

// Líneas de bebidas con su nombre comercial (en la base van como "cold-coffee").
export const lineLabel: Record<string, string> = { flow: 'Flow', 'cold-coffee': 'Cold Coffee' };

export const roleImageLabel: Record<string, string> = {
  card: 'Tarjeta',
  hero: 'Portada de ficha',
  cutout: 'Recorte sin fondo',
  gallery: 'Galería',
  cover: 'Portada del e-book',
  sample: 'Página de muestra',
};

export const orderStatusLabel: Record<string, string> = {
  pending: 'Esperando pago',
  processing: 'Pago en proceso',
  paid: 'Pagado',
  failed: 'Rechazado',
  canceled: 'Cancelado',
  refunded: 'Reembolsado',
  attention: 'Requiere atención',
};
export const orderStatusBadge: Record<string, string> = {
  pending: '',
  processing: 'badge-warn',
  paid: 'badge-ok',
  failed: 'badge-bad',
  canceled: 'badge-bad',
  refunded: 'badge-bad',
  attention: 'badge-warn',
};
// Una línea de ayuda bajo los estados que no se explican solos.
export const orderStatusHelp: Record<string, string> = {
  pending: 'El cliente todavía no ha pagado. Si no paga en una hora, el pedido se cancela solo y las unidades vuelven al inventario.',
  processing: 'El banco todavía está confirmando el pago (pasa con PSE). Puede tardar hasta dos días: no despaches hasta que diga “Pagado”.',
  failed: 'Mercado Pago rechazó el pago. No se cobró nada y no hay nada que despachar.',
  canceled: 'Pedido cancelado: no se cobró y las unidades volvieron al inventario.',
  refunded: 'Se devolvió el dinero al cliente. El banco puede tardar unos días en mostrárselo.',
};

export const fulfillmentLabel: Record<string, string> = {
  not_required: 'Digital',
  pending: 'Por preparar',
  preparing: 'Preparando',
  dispatched: 'En camino',
  delivered: 'Entregado',
  canceled: 'Entrega cancelada',
};
// Orden de la entrega y el botón que lleva al paso siguiente.
export const fulfillmentSteps = ['pending', 'preparing', 'dispatched', 'delivered'] as const;
export const nextStep: Record<string, { value: (typeof fulfillmentSteps)[number]; label: string } | undefined> = {
  pending: { value: 'preparing', label: 'Empezar a preparar' },
  preparing: { value: 'dispatched', label: 'Marcar en camino' },
  dispatched: { value: 'delivered', label: 'Marcar entregado' },
};
export const fulfillmentHelp: Record<string, string> = {
  pending: 'Ya está pagado. Cuando empieces a alistarlo, toca “Empezar a preparar”.',
  preparing: 'Cuando el pedido salga para donde el cliente, toca “Marcar en camino”.',
  dispatched: 'Cuando el cliente lo reciba, toca “Marcar entregado”.',
  delivered: 'Pedido entregado. No queda nada por hacer.',
  canceled: 'La entrega está cancelada.',
};

// La entrega solo significa algo en un pedido pagado: en uno sin pagar o en revisión, "Por preparar"
// invita a alistar algo que todavía no está confirmado.
export function deliveryStatus(o: { status: string; fulfillment: string; hasPhysical: boolean }): string | null {
  if (!o.hasPhysical) return 'Digital';
  if (o.status === 'paid' || o.fulfillment === 'delivered' || o.fulfillment === 'canceled') return fulfillmentLabel[o.fulfillment];
  return null;
}

// Estado que reporta Mercado Pago, en palabras.
const mpStatusLabel: Record<string, string> = {
  created: 'Esperando que el cliente pague',
  processed: 'Pago acreditado',
  processing: 'El banco está confirmando el pago',
  action_required: 'Esperando que el cliente termine el pago',
  failed: 'Pago rechazado',
  canceled: 'Pago cancelado',
  expired: 'El tiempo para pagar se venció',
  refunded: 'Dinero devuelto',
};
export const mpStatusText = (status: string | null | undefined) => (status ? mpStatusLabel[status] ?? 'Estado sin clasificar' : null);

// Nombre legible a partir del user agent, sin librerías ("Chrome en Windows").
export function deviceName(ua?: string | null) {
  if (!ua) return 'Dispositivo desconocido';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Otro';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Navegador';
  return `${browser} en ${os}`;
}
