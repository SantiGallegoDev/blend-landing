// Ayudantes del panel: entrar con contraseña y código, sesiones guardadas, usuarios de prueba
// con 2FA listo y llamadas directas a las acciones del panel (para probar permisos).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, request as playwrightRequest, type APIRequestContext, type APIResponse, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ADMIN_ORIGIN, OWNER, OWNER_STATE, OWNER_TOTP } from '../setup/env';
import { db, sql } from './db';
import { totpCode } from './totp';

export type AdminUser = { email: string; password: string; totpSecret?: string };
export type Role = 'owner' | 'admin' | 'operador';
export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

// Contexto sin cookies: para probar el panel "desde afuera" aunque el proyecto use la sesión del owner.
export const NO_SESSION: StorageState = { cookies: [], origins: [] };
export const SESSION_COOKIE = 'blend-admin.session_token';
export const TRUST_COOKIE = 'blend-admin.trust_device';

// Secreto TOTP del owner, guardado por admin/00-acceso.setup.ts al activar el 2FA.
export const ownerSecret = (): string => (JSON.parse(readFileSync(OWNER_TOTP, 'utf8')) as { secret: string }).secret;
export const owner = (): AdminUser => ({ ...OWNER, totpSecret: ownerSecret() });
export const ownerRow = async () => (await db.userByEmail(OWNER.email))!;

// Sesión del owner para llamar al panel sin navegador.
export const ownerApi = () => panelApi({ state: OWNER_STATE });

// Pesos como los muestra el panel ("$ 27.000") y el número que hay dentro de un texto con pesos.
export const formatCOP = (n: number) => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(n);
export const pesos = (text: string | null | undefined) => Number((text ?? '').replace(/[^0-9-]/g, ''));

// Los límites de intentos de Better Auth van por IP y ruta: cada contexto de pruebas usa la suya.
export const randomIp = () => `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;

// Llena el formulario de inicio de sesión. Si la cuenta ya tiene 2FA, escribe también el código.
export async function signIn(page: Page, user: AdminUser, opts: { remember?: boolean; next?: string } = {}) {
  await page.goto(`${ADMIN_ORIGIN}/admin/login${opts.next ? `?next=${encodeURIComponent(opts.next)}` : ''}`);
  await page.locator('#password-step input[name=email]').fill(user.email);
  await page.locator('#password-step input[name=password]').fill(user.password);
  if (opts.remember) await page.locator('#remember').check();
  await page.locator('#password-step button[type=submit]').click();
  if (user.totpSecret) {
    await expect(page.locator('#code-step')).toBeVisible();
    await page.locator('#code-step input[name=code]').fill(totpCode(user.totpSecret));
    await page.locator('#code-step button[type=submit]').click();
  }
}

// Recorre la pantalla /admin/seguridad/activar (contraseña → clave de la app → código → códigos de respaldo)
// y termina dentro del panel. Devuelve el secreto y los códigos que mostró la página.
export async function activateTwoFactor(page: Page, password: string): Promise<{ secret: string; backupCodes: string[] }> {
  await expect(page).toHaveURL(/\/admin\/seguridad\/activar\/?$/);
  await page.locator('#step-password input[name=password]').fill(password);
  await page.locator('#step-password').getByRole('button', { name: 'Continuar' }).click();
  await expect(page.locator('#secret')).toHaveText(/^[A-Z2-7]{16,}$/);
  const secret = (await page.locator('#secret').textContent())!.trim();
  await page.locator('#step-scan input[name=code]').fill(totpCode(secret));
  await page.locator('#step-scan').getByRole('button', { name: 'Activar' }).click();
  await expect(page.locator('#step-codes')).toBeVisible();
  const backupCodes = await page.locator('#codes li').allTextContents();
  await page.getByRole('link', { name: 'Ya los guardé, ir al panel' }).click();
  await expect(page).toHaveURL(/\/admin\/?$/);
  return { secret, backupCodes };
}

// Un código de 6 dígitos que seguro NO es válido ahora (el servidor acepta la ventana actual y las dos vecinas).
export function wrongTotp(secret: string): string {
  const valid = new Set([-1, 0, 1].map((s) => totpCode(secret, s)));
  for (let n = 0; ; n++) {
    const code = String(n * 111_111 % 1_000_000).padStart(6, '0');
    if (!valid.has(code)) return code;
  }
}

// ── Sesiones guardadas ─────────────────────────────────────────────────────

// La cookie de sesión dura 30 min y el servidor la renueva con cada uso; un archivo de estado no ve esas
// renovaciones. Se guarda como cookie de sesión del navegador (sin fecha) y el servidor decide cuándo vence.
export function withoutCookieExpiry(state: StorageState): StorageState {
  return { ...state, cookies: state.cookies.map((c) => (c.name === SESSION_COOKIE ? { ...c, expires: -1 } : c)) };
}

export function saveOwnerState(state: StorageState) {
  writeFileSync(OWNER_STATE, JSON.stringify(withoutCookieExpiry(state), null, 2));
}

export const ownerState = (): StorageState => JSON.parse(readFileSync(OWNER_STATE, 'utf8')) as StorageState;

// Contexto de peticiones contra el panel, con el Origin que exige (Astro y Better Auth lo verifican) y su propia IP.
export function panelApi(opts: { state?: StorageState | string; ip?: string } = {}): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: ADMIN_ORIGIN,
    storageState: opts.state ?? NO_SESSION,
    extraHTTPHeaders: { origin: ADMIN_ORIGIN, 'x-forwarded-for': opts.ip ?? randomIp() },
  });
}

// Inicia sesión por la API de autenticación (sin navegador): contraseña y, si la cuenta tiene 2FA, código.
export async function apiSignIn(user: AdminUser, opts: { ip?: string } = {}): Promise<APIRequestContext> {
  const api = await panelApi(opts);
  const res = await api.post('/admin/api/auth/sign-in/email', { data: { email: user.email, password: user.password } });
  expect(res.status(), `inicio de sesión de ${user.email}: ${await res.text()}`).toBe(200);
  if (((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect) {
    if (!user.totpSecret) throw new Error(`${user.email} tiene 2FA y no se conoce su secreto`);
    const verify = await api.post('/admin/api/auth/two-factor/verify-totp', { data: { code: totpCode(user.totpSecret) } });
    expect(verify.status(), `código de ${user.email}: ${await verify.text()}`).toBe(200);
  }
  return api;
}

// ¿La sesión guardada todavía sirve? (el panel responde 200 en vez de mandar a iniciar sesión).
export async function sessionWorks(state: StorageState | string): Promise<boolean> {
  const api = await panelApi({ state });
  try {
    return (await api.get('/admin/cuenta', { maxRedirects: 0 })).status() === 200;
  } finally {
    await api.dispose();
  }
}

// Deja OWNER_STATE con una sesión viva del owner. Las pruebas la llaman antes de empezar por si la guardada
// venció (30 min sin uso) o alguna prueba anterior la cerró.
export async function ensureOwnerState(): Promise<void> {
  if (existsSync(OWNER_STATE) && (await sessionWorks(OWNER_STATE))) return;
  await db.clearLoginGuard(OWNER.email);
  const api = await apiSignIn(owner());
  saveOwnerState(await api.storageState());
  await api.dispose();
}

// ── Usuarios de prueba ─────────────────────────────────────────────────────

export type Staff = AdminUser & { id: string; name: string; role: Role; totpSecret: string; backupCodes: string[]; state: StorageState };

let staffCount = 0;
export const staffEmail = (tag: string) => `${tag}.${Date.now().toString(36)}${++staffCount}${Math.floor(Math.random() * 1e4)}@equipo.test`;
export const STAFF_PASSWORD = 'Clave-De-Prueba-2026!';

// Deja una invitación vigente en la base (como la que crea el panel) y devuelve su enlace.
export async function seedInvitation(email: string, role: Role): Promise<{ id: string; token: string; url: string }> {
  const token = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const inviter = await ownerRow();
  await sql`
    insert into invitation (id, email, role, token_hash, invited_by, expires_at)
    values (${id}, ${email}, ${role}, ${createHash('sha256').update(token).digest('hex')}, ${inviter.id}, now() + interval '24 hours')`;
  return { id, token, url: `${ADMIN_ORIGIN}/admin/invitacion/${token}` };
}

// Activa el 2FA de la sesión actual por la API y devuelve el secreto y los códigos de respaldo.
export async function apiEnableTwoFactor(api: APIRequestContext, password: string): Promise<{ secret: string; backupCodes: string[] }> {
  const enable = await api.post('/admin/api/auth/two-factor/enable', { data: { password } });
  expect(enable.status(), `activar 2FA: ${await enable.text()}`).toBe(200);
  const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
  const secret = new URL(totpURI).searchParams.get('secret')!;
  const verify = await api.post('/admin/api/auth/two-factor/verify-totp', { data: { code: totpCode(secret) } });
  expect(verify.status(), `verificar 2FA: ${await verify.text()}`).toBe(200);
  return { secret, backupCodes };
}

// Crea una cuenta del panel por el camino real (invitación → aceptar → contraseña → 2FA), sin navegador,
// y devuelve sus credenciales y una sesión lista para `browser.newContext({ storageState })`.
// Con `twoFactor: false` la cuenta queda con contraseña y sesión, pero sin activar el 2FA.
export async function createStaff(role: Role, opts: { name?: string; twoFactor?: boolean; tag?: string } = {}): Promise<Staff> {
  const email = staffEmail(opts.tag ?? role);
  const name = opts.name ?? `${role === 'owner' ? 'Otilia' : role === 'admin' ? 'Ada' : 'Óscar'} ${role[0].toUpperCase()}${role.slice(1)} Prueba`;
  const invite = await seedInvitation(email, role);
  const api = await panelApi();
  const accept = await api.post(`/admin/invitacion/${invite.token}?_action=acceptInvite`, {
    form: { token: invite.token, name, password: STAFF_PASSWORD, confirm: STAFF_PASSWORD },
    maxRedirects: 0,
  });
  expect([200, 302, 303], `aceptar invitación: ${accept.status()} ${(await accept.text()).slice(0, 300)}`).toContain(accept.status());
  const row = await db.userByEmail(email);
  if (!row) throw new Error(`La invitación de ${email} no creó la cuenta`);

  const signInRes = await api.post('/admin/api/auth/sign-in/email', { data: { email, password: STAFF_PASSWORD } });
  expect(signInRes.status(), `inicio de sesión de ${email}: ${await signInRes.text()}`).toBe(200);
  let secret = '';
  let backupCodes: string[] = [];
  if (opts.twoFactor !== false) ({ secret, backupCodes } = await apiEnableTwoFactor(api, STAFF_PASSWORD));
  const state = withoutCookieExpiry(await api.storageState());
  await api.dispose();
  return { id: row.id, email, name, role, password: STAFF_PASSWORD, totpSecret: secret, backupCodes, state };
}

// Borra una cuenta de prueba y lo que dejó (sesiones, 2FA e invitaciones se van con ella). Si algo la
// referencia y no se puede borrar, queda desactivada y sin sesiones.
export async function removeStaff(...users: (Pick<Staff, 'email'> | string | undefined | null)[]) {
  for (const u of users) {
    if (!u) continue;
    const email = typeof u === 'string' ? u : u.email;
    if (email === OWNER.email) throw new Error('El owner sembrado no se borra');
    await sql`delete from invitation where email = ${email}`;
    await sql`delete from login_guard where email = ${email}`;
    const row = await db.userByEmail(email);
    if (!row) continue;
    try {
      await sql`delete from verification where value = ${row.id}`;
      await sql`delete from "user" where id = ${row.id}`;
    } catch {
      await sql`delete from session where user_id = ${row.id}`;
      await sql`update "user" set disabled = true where id = ${row.id}`;
    }
  }
}

// Página nueva con la sesión de otra cuenta (o sin sesión). Quien la pide cierra el contexto.
export async function pageAs(browser: Browser, state: StorageState | string | Pick<Staff, 'state'>, opts: { ip?: string } = {}): Promise<Page> {
  const storageState = typeof state !== 'string' && 'state' in state ? state.state : state;
  const context = await browser.newContext({ storageState, baseURL: ADMIN_ORIGIN, ...(opts.ip ? { extraHTTPHeaders: { 'x-forwarded-for': opts.ip } } : {}) });
  return context.newPage();
}

// ── Acciones del panel llamadas directamente ───────────────────────────────

// POST /_actions/<nombre>: lo mismo que hace el navegador, sin pasar por la interfaz. Las acciones con
// formulario reciben campos (los arreglos se repiten); las de JSON, el objeto tal cual.
export async function callAction(api: APIRequestContext, name: string, input: Record<string, unknown> = {}, opts: { json?: boolean } = {}): Promise<APIResponse> {
  // Sin seguir redirecciones: si el panel manda a otra parte (sin 2FA, sin sesión), la acción no corrió.
  if (opts.json) return api.post(`/_actions/${name}`, { data: input, maxRedirects: 0 });
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(input)) {
    for (const item of Array.isArray(v) ? v : [v]) body.append(k, String(item));
  }
  return api.post(`/_actions/${name}`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, data: body.toString(), maxRedirects: 0 });
}

// Código y mensaje del error de una acción (o null si salió bien).
export async function actionError(res: APIResponse): Promise<{ status: number; code?: string; message?: string } | null> {
  if (res.ok()) return null;
  const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  return { status: res.status(), code: body.code, message: body.message };
}

// ── Auditoría ──────────────────────────────────────────────────────────────

export type AuditRow = { id: number; action: string; entity: string | null; entity_id: string | null; user_id: string | null; before: any; after: any; ip: string | null };

// Último id del registro de auditoría: sirve de marca para mirar solo lo que pasó después.
export async function auditMark(): Promise<number> {
  const [row] = await sql<{ id: number | null }[]>`select max(id)::int as id from audit_log`;
  return row.id ?? 0;
}

export const auditSince = (mark: number, action?: string) =>
  action
    ? sql<AuditRow[]>`select id::int, action, entity, entity_id, user_id, before, after, ip from audit_log where id > ${mark} and action = ${action} order by id`
    : sql<AuditRow[]>`select id::int, action, entity, entity_id, user_id, before, after, ip from audit_log where id > ${mark} order by id`;

// ── Inventario como estaba ─────────────────────────────────────────────────

export type StockSnapshot = { at: Date; stock: { id: string; stock: number }[] };

// Foto del inventario antes de un grupo de pruebas que crea pedidos.
export async function stockSnapshot(): Promise<StockSnapshot> {
  const [{ at }] = await sql<{ at: Date }[]>`select now() as at`;
  const stock = await sql<{ id: string; stock: number }[]>`select id, stock from variant where track_stock`;
  return { at, stock: [...stock] };
}

// Deja el inventario como en la foto: cancela (por la acción real del panel) los pedidos sin pagar que
// las pruebas dejaron apartando unidades y devuelve cada variante a su cantidad inicial.
export async function restoreStock(snapshot: StockSnapshot | undefined): Promise<void> {
  if (!snapshot) return;
  const open = await sql<{ id: string }[]>`
    select id from "order" where created_at >= ${snapshot.at} and stock_state = 'reserved' and status in ('pending', 'processing')`;
  if (open.length) {
    await ensureOwnerState();
    const api = await ownerApi();
    for (const o of open) await callAction(api, 'orders.cancel', { orderId: o.id }).catch(() => null);
    await api.dispose();
  }
  // Lo que no se pudo cancelar (o quedó a medias) no debe seguir apartando unidades.
  await sql`update "order" set stock_state = 'released' where created_at >= ${snapshot.at} and stock_state = 'reserved'`;
  for (const v of snapshot.stock) await sql`update variant set stock = ${v.stock} where id = ${v.id}`;
}

// ── Catálogo como estaba ───────────────────────────────────────────────────

const CATALOG_TABLES = [
  { name: 'product', pk: ['id'] },
  { name: 'variant', pk: ['id'] },
  { name: 'product_image', pk: ['id'] },
  { name: 'bundle', pk: ['id'] },
  { name: 'bundle_variant', pk: ['bundle_id', 'variant_id'] },
] as const;
const CATALOG_SETTINGS = ['delivery', 'catalog_changed_at', 'published_at'];

export type CatalogSnapshot = {
  tables: { name: string; pk: readonly string[]; columns: string[]; rows: string }[];
  settings: { key: string; value: string }[];
};

// Foto del catálogo (productos, variantes con su stock, fotos, combos) y de los ajustes que lo acompañan
// (domicilio, "hay cambios sin publicar"). Las filas se guardan como JSON hecho por Postgres para
// devolverlas tal cual, sin perder tipos.
export async function catalogSnapshot(): Promise<CatalogSnapshot> {
  const tables: CatalogSnapshot['tables'] = [];
  for (const t of CATALOG_TABLES) {
    const columns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = ${t.name} and is_generated = 'NEVER' and identity_generation is null
      order by ordinal_position`;
    const [{ rows }] = await sql.unsafe<{ rows: string }[]>(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text as rows from "${t.name}" t`);
    tables.push({ ...t, columns: columns.map((c) => c.column_name), rows });
  }
  const settings = await sql<{ key: string; value: string }[]>`select key, value::text as value from setting where key in ${sql(CATALOG_SETTINGS)}`;
  return { tables, settings: [...settings] };
}

// Deja el catálogo como en la foto: borra lo que se creó después y devuelve cada fila a sus valores.
// (No recupera archivos borrados del almacenamiento: las pruebas solo quitan fotos que ellas mismas subieron.)
export async function restoreCatalog(snapshot: CatalogSnapshot | undefined): Promise<void> {
  if (!snapshot) return;
  await sql.begin(async (tx) => {
    for (const t of [...snapshot.tables].reverse()) {
      const current = t.pk.map((c) => `t."${c}"::text`).join(` || '|' || `);
      const saved = t.pk.map((c) => `(r->>'${c}')`).join(` || '|' || `);
      await tx.unsafe(`delete from "${t.name}" t where ${current} not in (select ${saved} from jsonb_array_elements($1::text::jsonb) r)`, [t.rows]);
    }
    for (const t of snapshot.tables) {
      const cols = t.columns.map((c) => `"${c}"`).join(', ');
      const updates = t.columns.filter((c) => !t.pk.includes(c)).map((c) => `"${c}" = excluded."${c}"`).join(', ');
      await tx.unsafe(
        `insert into "${t.name}" (${cols}) select ${cols} from jsonb_populate_recordset(null::"${t.name}", $1::text::jsonb)
         on conflict (${t.pk.map((c) => `"${c}"`).join(', ')}) do update set ${updates}`,
        [t.rows],
      );
    }
    for (const key of CATALOG_SETTINGS) {
      const saved = snapshot.settings.find((s) => s.key === key);
      if (!saved) await tx`delete from setting where key = ${key}`;
      else await tx.unsafe(`insert into setting (key, value) values ($1, $2::text::jsonb) on conflict (key) do update set value = excluded.value`, [key, saved.value]);
    }
  });
}

// ── Subidas de archivos ────────────────────────────────────────────────────

// Sube archivos a una ruta del panel con fetch de Node (sirve también para archivos muy grandes, que no
// conviene pasar por el navegador). `state` es la sesión con la que se sube; sin ella va sin cookies.
export async function panelUpload(
  path: string,
  files: { field: string; name: string; type: string; body: Uint8Array | Buffer }[],
  opts: { state?: StorageState | string; origin?: string | null; method?: string } = {},
): Promise<{ status: number; body: any }> {
  const state = typeof opts.state === 'string' ? (JSON.parse(readFileSync(opts.state, 'utf8')) as StorageState) : opts.state ?? NO_SESSION;
  const form = new FormData();
  for (const f of files) form.append(f.field, new Blob([f.body as Uint8Array<ArrayBuffer>], { type: f.type }), f.name);
  const headers: Record<string, string> = { cookie: state.cookies.map((c) => `${c.name}=${c.value}`).join('; '), 'x-forwarded-for': randomIp() };
  if (opts.origin !== null) headers.origin = opts.origin ?? ADMIN_ORIGIN;
  const res = await fetch(`${ADMIN_ORIGIN}${path}`, { method: opts.method ?? 'POST', headers, body: form, redirect: 'manual' });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // No es JSON: se devuelve el texto.
  }
  return { status: res.status, body };
}
