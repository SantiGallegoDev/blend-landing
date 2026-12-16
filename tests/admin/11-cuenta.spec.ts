// Mi cuenta: datos propios, sesiones abiertas, cambio de contraseña, códigos de respaldo y passkeys.
// Todo lo que cierra sesiones o cambia credenciales se hace con cuentas de prueba, no con el owner.
import { expect, test, type Page } from '@playwright/test';
import { OWNER } from '../setup/env';
import {
  STAFF_PASSWORD, apiSignIn, auditMark, auditSince, createStaff, ensureOwnerState, pageAs, panelApi, randomIp, removeStaff, sessionWorks, signIn, withoutCookieExpiry,
  type Staff,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { totpCode } from '../helpers/totp';

const NEW_PASSWORD = 'Otra-Clave-Distinta-2027!';
const created: Staff[] = [];
const staff = async (...args: Parameters<typeof createStaff>) => {
  const s = await createStaff(...args);
  created.push(s);
  return s;
};

test.beforeAll(async () => {
  await ensureOwnerState();
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
test.afterEach(async () => {
  await removeStaff(...created.splice(0));
});

const card = (page: Page, title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const sessions = (page: Page) => card(page, 'Sesiones abiertas').locator('ul.list > li');
// La sesión en uso lleva la marca "Esta sesión" (las demás, el botón "Cerrar esta sesión").
const currentBadge = (page: Page) => page.locator('.badge', { hasText: 'Esta sesión' });
const currentSession = (page: Page) => sessions(page).filter({ has: currentBadge(page) });
// Segunda sesión de la misma cuenta, como si hubiera entrado desde otro equipo.
async function secondSession(user: Staff) {
  const api = await apiSignIn(user, { ip: randomIp() });
  const state = withoutCookieExpiry(await api.storageState());
  await api.dispose();
  return state;
}

test('muestra mis datos y mis sesiones abiertas; el owner ve la suya marcada como la actual', async ({ page }) => {
  await page.goto('/admin/cuenta');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mi cuenta');
  await expect(page.getByText(`${OWNER.name} · ${OWNER.email} · Cuenta principal`)).toBeVisible();
  await expect(currentSession(page)).toHaveCount(1);
  // La sesión en uso no se puede cerrar desde la lista (para eso está "Cerrar sesión").
  await expect(currentSession(page).getByRole('button')).toHaveCount(0);
  await expect(page.getByText('Todavía no has activado ningún dispositivo.')).toBeVisible();
});

test('puedo cerrar otra sesión mía: esa deja de funcionar y la actual sigue', async ({ browser }) => {
  const user = await staff('operador', { name: 'Sara Sesiones' });
  const other = await secondSession(user);
  expect(await sessionWorks(other)).toBe(true);
  const page = await pageAs(browser, user);
  const mark = await auditMark();
  await page.goto('/admin/cuenta');
  await expect(page.getByText(`Sara Sesiones · ${user.email} · Ayudante`)).toBeVisible();
  await expect(sessions(page)).toHaveCount(2);
  await expect(currentSession(page)).toHaveCount(1);

  const [target] = await sql<{ id: string }[]>`select id from session where user_id = ${user.id} and token = ${decodeURIComponent(other.cookies.find((c) => c.name.endsWith('session_token'))!.value).split('.')[0]}`;
  await sessions(page).filter({ hasNot: currentBadge(page) }).getByRole('button', { name: 'Cerrar esta sesión' }).click();
  await expect(sessions(page)).toHaveCount(1);
  await expect(sessions(page).first().locator('.badge')).toHaveText('Esta sesión');
  expect(await sessionWorks(other)).toBe(false);
  expect(await sessionWorks(user.state)).toBe(true);
  expect(await auditSince(mark, 'session.revoke')).toMatchObject([{ user_id: user.id, entity_id: target.id }]);
  await page.context().close();
});

test('cambiar la contraseña: valida los datos, cierra las demás sesiones, la anterior deja de servir y se puede volver a la original', async ({ browser }) => {
  const user = await staff('admin', { name: 'Clara Claves' });
  const other = await secondSession(user);
  const page = await pageAs(browser, user, { ip: randomIp() });
  await page.goto('/admin/cuenta');
  const form = page.locator('#change-password');
  const fill = async (current: string, next: string, confirm = next) => {
    await db.clearRateLimits();
    await form.getByLabel('Contraseña actual').fill(current);
    await form.getByLabel('Nueva contraseña (mínimo 12 caracteres)').fill(next);
    await form.getByLabel('Repite la nueva contraseña').fill(confirm);
    await form.getByRole('button', { name: 'Cambiar y cerrar las demás sesiones' }).click();
  };

  await fill(STAFF_PASSWORD, NEW_PASSWORD, `${NEW_PASSWORD}x`);
  await expect(page.locator('#error')).toHaveText('Las contraseñas nuevas no coinciden.');
  await fill('no-es-mi-clave-actual', NEW_PASSWORD);
  await expect(page.locator('#error')).toHaveText('La contraseña no es correcta.');
  // Una contraseña corta no pasa ni saltándose el formulario.
  const raw = await panelApi({ state: user.state });
  expect((await raw.post('/admin/api/auth/change-password', { data: { currentPassword: STAFF_PASSWORD, newPassword: 'corta-123', revokeOtherSessions: true } })).status()).toBe(400);
  await raw.dispose();
  expect(await sessionWorks(other)).toBe(true);

  const mark = await auditMark();
  await fill(STAFF_PASSWORD, NEW_PASSWORD);
  await expect(page.locator('#ok')).toHaveText('Contraseña cambiada. Se cerraron las demás sesiones.');
  await expect(form.getByLabel('Contraseña actual')).toHaveValue('');
  expect(await auditSince(mark, 'auth.password_change')).toMatchObject([{ user_id: user.id }]);
  // La otra sesión murió; esta sigue.
  expect(await sessionWorks(other)).toBe(false);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mi cuenta');
  await expect(sessions(page)).toHaveCount(1);

  // La contraseña anterior ya no entra; la nueva sí (con el mismo código de la app).
  const visitor = await pageAs(browser, { cookies: [], origins: [] }, { ip: randomIp() });
  await signIn(visitor, { email: user.email, password: STAFF_PASSWORD });
  await expect(visitor.locator('#error')).toHaveText('Correo o contraseña incorrectos.');
  await db.clearLoginGuard(user.email);
  await signIn(visitor, { ...user, password: NEW_PASSWORD });
  await expect(visitor).toHaveURL(/\/admin\/?$/);
  await visitor.context().close();

  // De vuelta a la original.
  await fill(NEW_PASSWORD, STAFF_PASSWORD);
  await expect(page.locator('#ok')).toHaveText('Contraseña cambiada. Se cerraron las demás sesiones.');
  await db.clearRateLimits();
  const again = await apiSignIn(user, { ip: randomIp() });
  await again.dispose();
  await page.context().close();
});

test('generar códigos de respaldo nuevos pide la contraseña y anula los anteriores', async ({ browser }) => {
  const user = await staff('operador', { name: 'Rita Respaldo' });
  const page = await pageAs(browser, user, { ip: randomIp() });
  await page.goto('/admin/cuenta');
  const form = page.locator('#backup-codes');
  await form.getByLabel('Tu contraseña').fill('no-es-mi-clave-actual');
  await form.getByRole('button', { name: 'Generar códigos nuevos' }).click();
  await expect(page.locator('#error')).toHaveText('La contraseña no es correcta.');
  await expect(page.locator('#codes')).toBeHidden();

  const mark = await auditMark();
  await form.getByLabel('Tu contraseña').fill(STAFF_PASSWORD);
  await form.getByRole('button', { name: 'Generar códigos nuevos' }).click();
  await expect(page.locator('#ok')).toHaveText('Códigos nuevos generados. Guárdalos: no los volverás a ver.');
  await expect(page.locator('#codes li')).toHaveCount(10);
  const fresh = await page.locator('#codes li').allTextContents();
  expect(new Set(fresh).size).toBe(10);
  for (const code of fresh) expect(user.backupCodes).not.toContain(code);
  expect(await auditSince(mark, 'auth.backup_codes')).toMatchObject([{ user_id: user.id }]);
  // Al recargar ya no se muestran.
  await page.reload();
  await expect(page.locator('#codes')).toBeHidden();
  await page.context().close();

  // Entrando sin la app: un código viejo ya no sirve, uno nuevo sí (y una sola vez).
  const withBackup = async (code: string) => {
    await db.clearRateLimits();
    const api = await panelApi();
    expect((await api.post('/admin/api/auth/sign-in/email', { data: { email: user.email, password: STAFF_PASSWORD } })).status()).toBe(200);
    const status = (await api.post('/admin/api/auth/two-factor/verify-backup-code', { data: { code } })).status();
    await api.dispose();
    return status;
  };
  expect(await withBackup(user.backupCodes[0])).not.toBe(200);
  expect(await withBackup(fresh[0])).toBe(200);
  expect(await withBackup(fresh[0])).not.toBe(200);
  expect(await withBackup(fresh[1])).toBe(200);
});

test('passkey: se agrega desde Mi cuenta, permite entrar sin contraseña ni código, y se puede eliminar', async ({ browser }) => {
  const user = await staff('admin', { name: 'Pilar Passkey' });
  const page = await pageAs(browser, user, { ip: randomIp() });
  // Llavero virtual del navegador (como la huella o el PIN del equipo).
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  const mark = await auditMark();
  await page.goto('/admin/cuenta');
  await page.getByLabel('Nombre del dispositivo').fill('Portátil de prueba');
  await page.getByRole('button', { name: 'Activar en este dispositivo' }).click();
  const item = card(page, 'Entrar con huella o rostro').locator('ul.list > li');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('Portátil de prueba');
  expect(await sql`select 1 from passkey where user_id = ${user.id}`).toHaveLength(1);
  expect(await auditSince(mark, 'auth.passkey_add')).toMatchObject([{ user_id: user.id }]);

  // Cierra sesión y entra solo con la passkey.
  await page.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await page.locator('#passkey').click();
  await expect(page).toHaveURL(/\/admin\/?$/);
  await expect(page.locator('aside.sidebar .me-text')).toContainText('Pilar Passkey');

  // Eliminarla (con confirmación): ya no sirve para entrar.
  await page.goto('/admin/cuenta');
  page.once('dialog', (d) => void d.accept());
  await card(page, 'Entrar con huella o rostro').getByRole('button', { name: 'Quitar' }).click();
  await expect(page.getByText('Todavía no has activado ningún dispositivo.')).toBeVisible();
  expect(await sql`select 1 from passkey where user_id = ${user.id}`).toHaveLength(0);
  expect(await auditSince(mark, 'auth.passkey_delete')).toMatchObject([{ user_id: user.id }]);
  await page.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await page.locator('#passkey').click();
  await expect(page.locator('#error')).toHaveText('No se pudo entrar con la huella o el rostro. Entra con tu correo y contraseña.');
  await expect(page).toHaveURL(/\/admin\/login/);
  await page.context().close();
});

test('nadie puede apagar su verificación en dos pasos ni cambiar su correo o su rol desde su cuenta', async () => {
  const user = await staff('operador', { name: 'Tomás Tramposo' });
  const api = await panelApi({ state: user.state });
  const disable = await api.post('/admin/api/auth/two-factor/disable', { data: { password: STAFF_PASSWORD } });
  expect(disable.status()).toBe(403);
  expect(((await disable.json()) as { message: string }).message).toBe('La verificación en dos pasos es obligatoria.');
  expect((await api.post('/admin/api/auth/update-user', { data: { role: 'owner' } })).ok()).toBe(false);
  expect((await api.post('/admin/api/auth/update-user', { data: { disabled: false, twoFactorEnabled: false } })).ok()).toBe(false);
  expect((await api.post('/admin/api/auth/change-email', { data: { newEmail: 'otro@equipo.test' } })).ok()).toBe(false);
  expect((await api.post('/admin/api/auth/delete-user', { data: { password: STAFF_PASSWORD } })).ok()).toBe(false);
  await api.dispose();
  expect(await db.userByEmail(user.email)).toMatchObject({ role: 'operador', disabled: false, two_factor_enabled: true });
  // Y su código sigue siendo necesario para entrar.
  await db.clearRateLimits();
  const login = await panelApi();
  const res = await login.post('/admin/api/auth/sign-in/email', { data: { email: user.email, password: STAFF_PASSWORD } });
  expect(((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
  expect((await login.post('/admin/api/auth/two-factor/verify-totp', { data: { code: totpCode(user.totpSecret) } })).status()).toBe(200);
  await login.dispose();
});
