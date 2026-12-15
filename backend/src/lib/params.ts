// Parámetros que llegan en la dirección. Si se pasan tal cual a la consulta y no tienen la forma que
// espera la columna, Postgres la rechaza y la página responde 500: aquí se validan antes.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INT = 2_147_483_647;

// Un id que no es un UUID no puede existir: se responde 404 sin consultar.
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

// Entero positivo que cabe en una columna integer, o null (decimales, exponentes y números enormes no).
export function positiveInt(value: string | null | undefined): number | null {
  if (!value || !/^\d{1,10}$/.test(value)) return null;
  const n = Number(value);
  return n > 0 && n <= MAX_INT ? n : null;
}

// Texto de búsqueda: recortado y sin caracteres de control (un byte nulo hace fallar la consulta).
export const searchText = (value: string | null | undefined, max = 80) =>
  (value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
