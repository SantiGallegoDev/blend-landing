// Actividad: el registro de auditoría que ve el owner (quién hizo qué, con qué detalle y desde dónde).
import { expect, test, type Page } from '@playwright/test';
import { OWNER, OWNER_STATE } from '../setup/env';
import {
  STAFF_PASSWORD, actionError, callAction, createStaff, ensureOwnerState, ownerApi, ownerSecret, panelApi, removeStaff, restoreStock, seedInvitation, staffEmail,
  stockSnapshot, type Staff, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { lata } from '../helpers/shop';

let stock: StockSnapshot;
let ada: Staff;
test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  ada = await createStaff('admin', { name: 'Ada Auditada', tag: 'actividad' });
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
test.afterAll(async () => {
  await removeStaff(ada);
  await restoreStock(stock);
});

const rows = (page: Page) => page.locator('section.card tbody tr');
// Columnas: 0 fecha, 1 quién, 2 acción, 3 detalle (una frase; la IP va dentro de "Desde dónde", plegada).
const cell = (row: ReturnType<typeof rows>, n: number) => row.locator('td').nth(n);
const origin = (row: ReturnType<typeof rows>) => row.locator('details.more-info');
const ROLE_CHANGE = 'Ada Auditada: de «Administración» a «Ayudante».';

test('cada acción queda con quién la hizo, qué cambió y desde qué IP; lo más reciente primero', async ({ page }) => {
  // El owner cambia un rol y ajusta inventario desde una IP conocida.
  const api = await panelApi({ state: OWNER_STATE, ip: '203.0.113.77' });
  expect(await actionError(await callAction(api, 'changeRole', { userId: ada.id, role: 'operador' }))).toBeNull();
  const v = lata('detox');
  const units = await db.stock(v.id);
  expect(await actionError(await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'restock', quantity: 3, note: 'Conteo para auditoría' }))).toBeNull();
  await api.dispose();
  // Alguien intenta entrar con un correo que no existe, desde otra IP.
  const stranger = staffEmail('desconocido');
  const outside = await panelApi({ ip: '198.51.100.23' });
  expect((await outside.post('/admin/api/auth/sign-in/email', { data: { email: stranger, password: 'no-es-la-clave-123' } })).status()).toBe(401);
  await outside.dispose();
  await db.clearLoginGuard(stranger);

  await page.goto('/admin/actividad');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Actividad');

  const failed = rows(page).filter({ hasText: stranger });
  await expect(cell(failed, 1)).toHaveText(stranger);
  await expect(cell(failed, 2)).toHaveText('Intento de inicio de sesión fallido');
  // La IP no ocupa una columna: está en "Desde dónde", plegada hasta que alguien la abre.
  await expect(origin(failed)).not.toHaveAttribute('open');
  await expect(origin(failed).getByText('Dirección IP: 198.51.100.23')).toBeHidden();
  await origin(failed).locator('summary').click();
  await expect(origin(failed).locator('summary')).toHaveText('Desde dónde');
  await expect(origin(failed).getByText('Dirección IP: 198.51.100.23')).toBeVisible();

  // El detalle es una frase, no los datos crudos.
  const role = rows(page).filter({ hasText: ROLE_CHANGE }).first();
  await expect(cell(role, 1)).toContainText(OWNER.name);
  await expect(cell(role, 1)).toContainText(OWNER.email);
  await expect(cell(role, 2)).toHaveText('Cambió un rol');
  await expect(origin(role)).toContainText('Dirección IP: 203.0.113.77');
  await expect(cell(role, 0)).not.toHaveText('');

  const adjust = rows(page).filter({ hasText: 'Conteo para auditoría' }).first();
  await expect(cell(adjust, 1)).toContainText(OWNER.name);
  await expect(cell(adjust, 2)).toHaveText('Ajustó el inventario');
  await expect(cell(adjust, 3)).toContainText(`${v.product} (${v.name}): de ${units} a ${units + 3} unidades. Nota: “Conteo para auditoría”.`);
  // El producto va enlazado para abrirlo de una.
  await expect(cell(adjust, 3).getByRole('link', { name: `${v.product} (${v.name})` })).toHaveAttribute('href', /^\/admin\/productos\/[0-9a-f-]{36}$/);
  await expect(origin(adjust)).toContainText('Dirección IP: 203.0.113.77');
  // Ni llaves ni comillas de programa en toda la tabla.
  for (const raw of ['{"', '"role"', '"stock"']) await expect(page.locator('section.card tbody')).not.toContainText(raw);

  // Lo que hizo la persona invitada aparece a su nombre.
  const accepted = rows(page).filter({ hasText: 'Aceptó una invitación' }).filter({ hasText: ada.email }).first();
  await expect(cell(accepted, 1)).toContainText('Ada Auditada');

  // Orden: el intento fallido (lo último) va antes que el ajuste, y este antes que el cambio de rol.
  const texts = await rows(page).allTextContents();
  const index = (needle: string) => texts.findIndex((t) => t.includes(needle));
  expect(index(stranger)).toBeGreaterThanOrEqual(0);
  expect(index(stranger)).toBeLessThan(index('Conteo para auditoría'));
  expect(index('Conteo para auditoría')).toBeLessThan(index(ROLE_CHANGE));
});

test('muestra 50 registros por página y "Ver anteriores" sigue con los más viejos, sin repetir', async ({ page }) => {
  try {
    for (let i = 1; i <= 60; i++) await sql`insert into audit_log (action, after) values ('prueba.paginacion', ${sql.json({ n: i })})`;
    await page.goto('/admin/actividad');
    await expect(rows(page)).toHaveCount(50);
    // Una acción que el panel no conoce muestra sus datos sin llaves ni comillas.
    await expect(cell(rows(page).first(), 3)).toHaveText('n: 60');
    await expect(cell(rows(page).last(), 3)).toHaveText('n: 11');
    // Sin usuario se muestra una raya; sin IP no hay "Desde dónde".
    await expect(cell(rows(page).first(), 1)).toHaveText('—');
    await expect(origin(rows(page).first())).toHaveCount(0);

    await page.getByRole('link', { name: 'Ver anteriores' }).click();
    await expect(page).toHaveURL(/\/admin\/actividad\?antes=\d+$/);
    await expect(cell(rows(page).first(), 3)).toHaveText('n: 10');
    await expect(rows(page).filter({ hasText: /n: 1\s*$/ })).toHaveCount(1);
    await expect(rows(page).filter({ hasText: 'n: 11' })).toHaveCount(0);
  } finally {
    await sql`delete from audit_log where action = 'prueba.paginacion'`;
  }
});

test('el registro nunca guarda contraseñas, claves del 2FA, códigos de respaldo ni enlaces de invitación', async ({ page }) => {
  const invitation = await seedInvitation(staffEmail('secreto'), 'operador');
  try {
    // Una vuelta completa de cosas sensibles: invitar, entrar, cambiar contraseña y generar códigos.
    const api = await panelApi({ state: ada.state });
    const changed = await api.post('/admin/api/auth/change-password', { data: { currentPassword: STAFF_PASSWORD, newPassword: `${STAFF_PASSWORD}-nueva`, revokeOtherSessions: false } });
    expect(changed.status()).toBe(200);
    const codes = await api.post('/admin/api/auth/two-factor/generate-backup-codes', { data: { password: `${STAFF_PASSWORD}-nueva` } });
    expect(codes.status()).toBe(200);
    const { backupCodes } = (await codes.json()) as { backupCodes: string[] };
    await api.dispose();

    const secrets = [OWNER.password, STAFF_PASSWORD, ownerSecret(), ada.totpSecret, ada.backupCodes[0], backupCodes[0], invitation.token];
    for (const secret of secrets) {
      const found = await sql`select id from audit_log where coalesce(before::text, '') like ${`%${secret}%`} or coalesce(after::text, '') like ${`%${secret}%`} or coalesce(entity_id, '') like ${`%${secret}%`}`;
      expect(found, `"${secret.slice(0, 4)}…" en el registro`).toHaveLength(0);
    }
    await page.goto('/admin/actividad');
    const html = await page.content();
    for (const secret of secrets) expect(html.includes(secret), `"${secret.slice(0, 4)}…" en la página`).toBe(false);
    await expect(rows(page).filter({ hasText: 'Cambió su contraseña' }).first()).toContainText('Ada Auditada');
    await expect(rows(page).filter({ hasText: 'Generó códigos de respaldo' }).first()).toContainText('Ada Auditada');
  } finally {
    await sql`delete from invitation where id = ${invitation.id}`;
  }
});

// CORREGIDO el 15 dic 2026; así fallaba antes (menor): un valor raro en ?antes= (decimal, enorme) llega tal cual a la consulta y Postgres la
// rechaza: la página responde 500 en vez de ignorarlo. Lo mismo pasa en la lista de pedidos.
//   backend/src/pages/admin/actividad.astro:13 y backend/src/pages/admin/pedidos/index.astro:18 (Number(...) sin validar que sea un entero razonable)
test('una dirección con el número de página mal escrito no rompe la lista de actividad ni la de pedidos', async () => {
  const api = await ownerApi();
  const statuses: Record<string, number> = {};
  for (const path of ['/admin/actividad?antes=1.5', '/admin/actividad?antes=1e99', '/admin/pedidos?antes=1.5', '/admin/pedidos?vista=todos&q=99999999999999999999']) {
    statuses[path] = (await api.get(path, { maxRedirects: 0 })).status();
  }
  await api.dispose();
  expect(Object.values(statuses).filter((s) => s >= 500), JSON.stringify(statuses)).toHaveLength(0);
});
