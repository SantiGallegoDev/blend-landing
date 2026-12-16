// Datos de contacto y ajustes globales de Blend.
// Fuente: CATÁLOGO_BLEND (agosto 2026). Los productos viven en src/content/.

export const site = {
  name: 'Blend',
  // WhatsApp del catálogo: 311 366 7282 (Colombia).
  whatsapp: '573113667282',
  whatsappDisplay: '311 366 7282',
  email: 'ventas@univerxoblend.com',
  instagram: 'univerxo_blend',
  city: 'Armenia, Quindío',
  // Cobertura cuando no hay catálogo del panel; con él sale de sus municipios (getDelivery en shop.ts).
  deliveryArea: 'Armenia y otros municipios del Quindío',
  // Lo único que se promete sobre tiempos de entrega: no agregar horas ni plazos sin confirmarlos.
  deliveryPromise: 'Si hay disponibilidad, entregamos de inmediato',
  // Solo para eventos y bebidas personalizadas, no para la compra normal.
  eventsNotice: 'Los eventos y las bebidas personalizadas se encargan con mínimo 24 horas.',
  // Lema del catálogo.
  claim: 'Bienestar, sabor e historias que nos conectan.',
  founders: 'Katherine y Simón',
  // Fase 4: se activa cuando el pago con Mercado Pago esté integrado y probado.
  checkoutEnabled: false,
} as const;

export function waLink(text = 'Hola Blend, quiero hacer un pedido.'): string {
  return `https://wa.me/${site.whatsapp}?text=${encodeURIComponent(text)}`;
}

export const instagramUrl = `https://instagram.com/${site.instagram}`;

// "A", "A y B", "A, B y C".
export function listText(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} y ${items.at(-1)}` : items[0] ?? '';
}

export function formatCOP(value: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(value);
}

export const navLinks = [
  { label: 'Bebidas', href: '/bebidas' },
  { label: 'Combos', href: '/combos' },
  { label: 'E-books', href: '/digital' },
  { label: 'Nosotros', href: '/nosotros' },
  { label: 'Negocios', href: '/negocios' },
] as const;

// Sellos de la etiqueta (Wellness Collection).
export const seals = [
  'Sin azúcar añadida',
  'Keto friendly',
  'Ingredientes 100 % naturales',
  'Mantener refrigerado',
] as const;

export type DrinkFormat = {
  id: string;
  label: string;
  detail?: string;
  price: number;
  note?: string;
  // Latas que trae el formato (six pack = 6). Sirve para mostrar el precio por lata.
  units?: number;
  // Con el catálogo del panel: qué agrega al carrito (una variante o el combo).
  variantId?: string;
  bundleId?: string;
  // Combos: lo que se ahorra frente a las mismas latas sueltas, y si admite mezclar sabores.
  saving?: number;
  mix?: boolean;
};

// "$7.000 por lata" para formatos de varias unidades; vacío para la lata suelta.
export function perUnit(f: DrinkFormat): string {
  return f.units && f.units > 1 ? `${formatCOP(Math.round(f.price / f.units))} por lata` : '';
}

export const drinkLines = {
  flow: {
    name: 'Flow',
    short: 'Bebidas refrigeradas con fruta, raíces y vitamina C.',
    // Precios del catálogo para toda la línea.
    formats: [
      { id: 'lata', label: 'Lata', detail: '330 ml', price: 10000 },
      { id: 'six', label: 'Six pack', detail: '6 × 330 ml', price: 48000, units: 6, note: 'Ármalo con los sabores que quieras.', saving: 12000, mix: true },
      { id: 'litro', label: '1 litro', price: 25000 },
    ] as DrinkFormat[],
  },
  'cold-coffee': {
    name: 'Cold Coffee',
    short: 'El café que amas, ahora frío y listo para acompañarte.',
    // En Cold Coffee el precio va en cada bebida (Latte Ice y Americano Ice difieren).
    formats: [] as DrinkFormat[],
  },
} as const;

export type DrinkLine = keyof typeof drinkLines;

// Eventos y bebidas personalizadas (catálogo, p. 9).
export const events = {
  title: '¿Tienes un evento?',
  lead: 'Sorprende a tus invitados con una bebida creada especialmente para ese momento.',
  motto: 'Tú la imaginas, en Blend la enlatamos.',
  note: 'Momentos únicos merecen detalles únicos.',
  waText: 'Hola Blend, tengo un evento y quiero una bebida personalizada.',
} as const;

// Distribuidores (página /negocios)
export const stockists = [
  ['01', 'Mocawa Café', 'Armenia · Quindío'],
] as const;

export const placeTags = [
  'Cafés', 'Estudios de yoga', 'Gimnasios boutique',
  'Hoteles', 'Co-workings', 'Tiendas pequeñas',
] as const;
