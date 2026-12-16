// Títulos, descripciones y datos estructurados que se arman con el catálogo,
// para que el precio y los ingredientes que ve Google sean siempre los del panel.
import type { CollectionEntry } from 'astro:content';
import { site, instagramUrl, formatCOP, listText } from './site';

type Node = Record<string, unknown>;
type Drink = CollectionEntry<'bebidas'>['data'];

const lower = (x: string) => x.charAt(0).toLowerCase() + x.slice(1);

// Dirección absoluta en su forma canónica: sin barra final (salvo el inicio).
export function absoluteUrl(path = '/'): string {
  const url = new URL(path, import.meta.env.SITE);
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

// "Detox: bebida de piña, hierbabuena y apio · Blend" / "Latte Ice: café frío con leche en lata · Blend"
export function drinkTitle(d: Drink): string {
  const what =
    d.line === 'cold-coffee'
      ? `café frío${d.ingredients.some((i) => /leche/i.test(i)) ? ' con leche' : ''} en lata`
      : `bebida de ${listText(d.ingredients.slice(0, 3).map(lower))}`;
  return `${d.name}: ${what} · Blend`;
}

// Si el panel trae una "Descripción para Google", manda esa. Si está vacía se arma sola:
// "Detox de Blend: piña, …, con vitamina C. Lata de 330 ml sin azúcar añadida, $ 10.000. Entrega fría en el Quindío."
export function drinkDescription(d: Drink): string {
  const custom = d.seoDescription?.trim();
  if (custom) return custom;
  const extras = d.extras.length > 0 ? `, con ${listText(d.extras.map(lower))}` : '';
  const sugar = d.badges.some((b) => /sin azúcar añadida/i.test(b)) ? ' sin azúcar añadida' : '';
  const price = d.price ? `, ${formatCOP(d.price)}` : '';
  return `${d.name} de Blend: ${listText(d.ingredients.map(lower))}${extras}. Lata de ${d.volume}${sugar}${price}. Entrega fría en el Quindío.`;
}

// ── Datos estructurados (schema.org). BaseLayout los junta en un solo @graph. ──

const HOME = absoluteUrl('/');
export const ORG_ID = `${HOME}#organizacion`;

// Sin horario ni políticas: solo lo que es cierto y está publicado en la web.
export function organizationLd(cities: string[]): Node {
  return {
    '@type': 'Organization',
    '@id': ORG_ID,
    name: site.name,
    url: HOME,
    logo: absoluteUrl('/email/logo-blend.png'),
    image: absoluteUrl('/og-blend.jpg'),
    slogan: site.claim,
    sameAs: [instagramUrl],
    email: site.email,
    telephone: `+${site.whatsapp}`,
    address: { '@type': 'PostalAddress', addressLocality: 'Armenia', addressRegion: 'Quindío', addressCountry: 'CO' },
    areaServed:
      cities.length > 0
        ? cities.map((name) => ({ '@type': 'City', name: `${name}, Quindío` }))
        : { '@type': 'AdministrativeArea', name: 'Quindío' },
  };
}

export function websiteLd(): Node {
  return { '@type': 'WebSite', '@id': `${HOME}#sitio`, name: site.name, url: HOME, inLanguage: 'es-CO', publisher: { '@id': ORG_ID } };
}

// Migas de pan: [{ name: 'Bebidas', path: '/bebidas' }, { name: 'Detox', path: '/bebidas/detox' }].
export function breadcrumbLd(trail: { name: string; path: string }[]): Node {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: [{ name: 'Inicio', path: '/' }, ...trail].map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}

export function itemListLd(name: string, items: { name: string; path: string }[]): Node {
  return {
    '@type': 'ItemList',
    name,
    numberOfItems: items.length,
    itemListElement: items.map((item, i) => ({ '@type': 'ListItem', position: i + 1, name: item.name, url: absoluteUrl(item.path) })),
  };
}

export function faqLd(items: { q: string; a: string }[]): Node {
  return {
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({ '@type': 'Question', name: item.q, acceptedAnswer: { '@type': 'Answer', text: item.a } })),
  };
}

export function productLd(opts: {
  slug: string;
  drink: Drink;
  category: string;
  image: string;
  // Valor del domicilio en el panel (null = sin valor: no se declara envío).
  deliveryFee: number | null;
}): Node {
  const { slug, drink: d, category, image, deliveryFee } = opts;
  const url = absoluteUrl(`/bebidas/${slug}`);
  const node: Node = {
    '@type': 'Product',
    '@id': `${url}#producto`,
    name: d.name,
    description: d.description,
    image: absoluteUrl(image),
    url,
    sku: slug,
    brand: { '@type': 'Brand', name: site.name },
    category,
    size: d.volume,
  };
  if (d.price) {
    node.offers = {
      '@type': 'Offer',
      url,
      price: d.price,
      priceCurrency: 'COP',
      availability: d.available ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@id': ORG_ID, '@type': 'Organization', name: site.name, url: HOME },
      // Un solo valor por pedido, solo dentro del Quindío. Sin tiempos: no hay un plazo confirmado.
      ...(deliveryFee !== null && {
        shippingDetails: {
          '@type': 'OfferShippingDetails',
          shippingRate: { '@type': 'MonetaryAmount', value: deliveryFee, currency: 'COP' },
          shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'CO', addressRegion: 'Quindío' },
        },
      }),
    };
  }
  return node;
}
