// Stock en vivo desde el panel: { [variantId]: unidades | null }. null = sin límite conocido:
// la variante no lleva inventario, o hay al menos tantas unidades como el tope que publica la API.
// Si la API no responde, devuelve null y la página sigue funcionando sin límites.
export type Stock = Record<string, number | null>;

// La API publica el stock con tope para no revelar el inventario real: ese número significa
// "esa cantidad o más", no cuántas quedan.
const DEFAULT_CAP = 20;

let pending: Promise<Stock | null> | null = null;

export function loadStock(api: string): Promise<Stock | null> {
  pending ??= fetch(`${api}/api/stock`)
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => {
      if (!body?.stock) return null;
      const cap = typeof body.cap === 'number' ? body.cap : DEFAULT_CAP;
      return Object.fromEntries(Object.entries(body.stock as Stock).map(([id, n]) => [id, n != null && n >= cap ? null : n]));
    })
    .catch(() => null);
  return pending;
}
