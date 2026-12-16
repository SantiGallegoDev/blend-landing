// Formatos, precios y carrito. Con el catálogo del panel (BLEND_API_URL) todo sale de las
// variantes y combos de la API; sin él, de drinkLines en site.ts y los pedidos van a WhatsApp.
import { getCollection, getEntry, type CollectionEntry } from 'astro:content';
import { API_URL, CHECKOUT_ON, bundleUnitPrice } from './blend-api';
import { getDrinks } from './catalog';
import { site, drinkLines, formatCOP, listText, type DrinkFormat } from './site';

export const cartEnabled = (site.checkoutEnabled || CHECKOUT_ON) && !!API_URL;

// ── Domicilio ──────────────────────────────────────────────────────────────
// Todo lo que la web dice del domicilio sale de aquí: una sola forma de nombrar la cobertura,
// el valor que cobra el panel y la única promesa de tiempos que existe (site.deliveryPromise).

// El Quindío tiene 12 municipios: con todos activos la cobertura es el departamento entero.
const QUINDIO_TOWNS = 12;

function areaText(cities: string[]): string {
  if (cities.length === 0) return site.deliveryArea;
  if (cities.length >= QUINDIO_TOWNS) return 'todo el Quindío';
  if (cities.length === 1) return cities[0];
  return cities.includes('Armenia') ? 'Armenia y otros municipios del Quindío' : 'varios municipios del Quindío';
}

export type Delivery = {
  // null: el domicilio aún no tiene valor en el panel (o no hay catálogo del panel).
  fee: number | null;
  cities: string[];
  note: string;
  // "Armenia y otros municipios del Quindío"
  area: string;
  // "Armenia, Calarcá y Circasia" (vacío sin catálogo del panel).
  citiesText: string;
  // "Domicilio $ 7.000 por pedido" (vacío si no hay valor).
  feeText: string;
  // "Si hay disponibilidad, entregamos de inmediato: después de pagar te escribimos…"
  promise: string;
};

export async function getDelivery(): Promise<Delivery> {
  const config = (await getEntry('domicilio', 'config'))?.data;
  const cities = config?.cities ?? [];
  const fee = config?.fee ?? null;
  return {
    fee,
    cities,
    note: config?.note ?? '',
    area: areaText(cities),
    citiesText: listText(cities),
    feeText: fee === null ? '' : fee === 0 ? 'Domicilio gratis' : `Domicilio ${formatCOP(fee)} por pedido`,
    promise: cartEnabled
      ? `${site.deliveryPromise}: después de pagar te escribimos por WhatsApp para acordar la hora.`
      : `${site.deliveryPromise}: acordamos la hora contigo por WhatsApp.`,
  };
}

// ── Combos ─────────────────────────────────────────────────────────────────

export type Combo = CollectionEntry<'combos'>['data'] & { id: string };

// Combos activos del panel, en el orden del panel (y por nombre si empatan).
export async function getCombos(): Promise<Combo[]> {
  const combos = await getCollection('combos');
  return combos
    .map((c) => ({ id: c.id, ...c.data }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'es'));
}

// El combo del inicio: el destacado en el panel o, si ninguno, el primero.
export async function getFeaturedCombo(): Promise<Combo | undefined> {
  const combos = await getCombos();
  return combos.find((c) => c.featured) ?? combos[0];
}

// El combo al que entra esta bebida (el primero que incluya alguna de sus variantes).
export async function comboForDrink(drink: CollectionEntry<'bebidas'>): Promise<Combo | undefined> {
  const ids = new Set(drink.data.variants.map((v) => v.id));
  return (await getCombos()).find((c) => c.variantIds.some((id) => ids.has(id)));
}

// Sabores de un combo en el orden del catálogo: la variante que entra, su precio dentro del
// combo y lo que vale la misma lata suelta.
export function comboFlavors(combo: Combo, drinks: CollectionEntry<'bebidas'>[]) {
  return drinks.flatMap((drink) => {
    const v = drink.data.variants.find((x) => combo.variantIds.includes(x.id));
    return v ? [{ drink, variantId: v.id as string | undefined, unit: bundleUnitPrice(combo, v.id), loose: v.price }] : [];
  });
}

// "Six pack" para combos de 6; si no, "Combo de N".
export const comboLabel = (size: number) => (size === 6 ? 'Six pack' : `Combo de ${size}`);

// "Seis latas" / "8 latas".
export const cansText = (size: number) => (size === 6 ? 'Seis latas' : `${size} latas`);

// Texto de un combo sin descripción en el panel: neutro y con sus sabores reales.
export function comboDescription(size: number, flavors: string[]): string {
  if (flavors.length === 0) return `${cansText(size)} para armar a tu gusto.`;
  if (flavors.length === 1) return `${cansText(size)} de ${flavors[0]}.`;
  return `${cansText(size)} combinadas a tu gusto: todas del mismo sabor o una mezcla de ${listText(flavors)}.`;
}

// Lo que se ahorra frente a las mismas latas sueltas. Solo cuando la cuenta es la misma
// con cualquier combinación de sabores; si no, 0 (y no se dice nada).
export function comboSaving(size: number, flavors: { loose: number; unit: number }[]): number {
  if (flavors.length === 0) return 0;
  const diff = flavors[0].loose - flavors[0].unit;
  return diff > 0 && flavors.every((f) => f.loose - f.unit === diff) ? size * diff : 0;
}

// "Lata 330 ml" → id 'lata', label 'Lata', detail '330 ml'. "1 litro" queda entero.
function fromVariant(v: { id: string; name: string; price: number }): DrinkFormat {
  const m = v.name.match(/^(.*?)\s+(\d.*)$/);
  const id = /lata/i.test(v.name) ? 'lata' : /litro/i.test(v.name) ? 'litro' : v.id;
  return { id, label: m ? m[1] : v.name, detail: m ? m[2] : undefined, price: v.price, variantId: v.id };
}

export async function drinkFormats(drink: CollectionEntry<'bebidas'>): Promise<DrinkFormat[]> {
  const d = drink.data;
  if (d.variants.length === 0) {
    const line = drinkLines[d.line];
    return line.formats.length > 0 ? [...line.formats] : [{ id: 'lata', label: 'Lata', detail: d.volume, price: d.price ?? 0 }];
  }
  const formats = d.variants.map(fromVariant);
  const combo = await comboForDrink(drink);
  const can = combo && d.variants.find((v) => combo.variantIds.includes(v.id));
  if (combo && can) {
    // Un combo lleno de este sabor: con precio por sabor, size × el precio de este sabor en el combo.
    const unit = bundleUnitPrice(combo, can.id);
    formats.splice(1, 0, {
      id: 'six',
      label: comboLabel(combo.size),
      detail: `${combo.size} × ${d.volume}`,
      price: combo.size * unit,
      units: combo.size,
      bundleId: combo.id,
      note: combo.description,
      saving: Math.max(0, combo.size * (can.price - unit)),
      // Con un solo sabor no hay nada que combinar en /combos.
      mix: combo.variantIds.length > 1,
    });
  }
  return formats;
}

// Precios de la línea Flow para tablas y textos generales.
export async function flowFormats(): Promise<DrinkFormat[]> {
  const flow = (await getDrinks()).find((d) => d.data.line === 'flow' && d.data.variants.length > 0);
  return flow ? drinkFormats(flow) : [...drinkLines.flow.formats];
}
