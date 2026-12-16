// Acceso al panel: quién entra, quién no, y qué pasa con las sesiones.
// Casi todo se prueba con una cuenta propia (no la del owner) para no tocar la sesión guardada.
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_ORIGIN, API_ORIGIN, OWNER_STATE } from '../setup/env';
import {
  NO_SESSION, SESSION_COOKIE, TRUST_COOKIE, actionError, apiSignIn, auditMark, auditSince, callAction, createStaff, ensureOwnerState, pageAs, panelApi, randomIp,
  removeStaff, signIn, wrongTotp, type Staff,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { waitForEmail, printedEmails } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { lata, seed } from '../helpers/shop';
import { totpCode } from '../helpers/totp';

// Estas pruebas empiezan sin sesión (el proyecto usa por defecto la del owner).
test.use({ storageState: NO_SESSION });

const GENERIC_ERROR = 'Correo o contraseña incorrectos.';
const errorBox = (page: Page) => page.locator('#error');

let staff: Staff;

test.beforeAll(async () => {
  await ensureOwnerState();
  staff = await createStaff('admin', { tag: 'acceso' });
});
test.afterAll(async () => {
  await removeStaff(staff);
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
test.afterEach(async () => {
  // Ningún bloqueo de estas pruebas debe pasar a la siguiente.
  await db.clearLoginGuard(staff.email);
  await sql`update two_factor set failed_verification_count = 0, locked_until = null where user_id = ${staff.id}`;
});

const sessionsOf = (userId: string) => sql<{ id: string; token: string; expires_at: Date; created_at: Date }[]>`select id, token, expires_at, created_at from session where user_id = ${userId} order by created_at`;

test.describe('sin sesión', () => {
  const pages = ['/admin', '/admin/pedidos', '/admin/productos', '/admin/inventario', '/admin/entregas', '/admin/usuarios', '/admin/alertas', '/admin/actividad', '/admin/cuenta', '/admin/seguridad/activar'];

  test('cada página del panel manda a iniciar sesión y recuerda a dónde iba (next)', async ({ page }) => {
    const api = await panelApi();
    for (const path of pages) {
      const res = await api.get(path, { maxRedirects: 0 });
      expect(res.status(), path).toBe(302);
      expect(res.headers().location, path).toBe(`/admin/login?next=${encodeURIComponent(path)}`);
    }
    // Un pedido concreto tampoco se ve.
    const detail = await api.get('/admin/pedidos/11111111-2222-4333-8444-555555555555', { maxRedirects: 0 });
    expect(detail.status()).toBe(302);
    await api.dispose();

    await page.goto('/admin/pedidos');
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/login?next=%2Fadmin%2Fpedidos`);
    await expect(page.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
    // La pantalla de acceso no muestra el menú ni datos del panel.
    await expect(page.getByRole('link', { name: 'Pedidos' })).toHaveCount(0);
  });

  test('las acciones, subidas y el botón de publicar no hacen nada', async () => {
    const v = lata('detox');
    const stock = await db.stock(v.id);
    const hooks = (await mocks.vercelHooks()).length;
    const api = await panelApi();

    const action = await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'restock', quantity: 5 });
    expect(action.status()).toBe(401);
    const json = await callAction(api, 'catalog.saveBundle', { id: seed().bundles[0].id }, { json: true });
    expect(json.status()).toBe(401);
    const invite = await callAction(api, 'invite', { email: 'intruso@equipo.test', role: 'owner' });
    expect(invite.status()).toBe(401);

    const publish = await api.post('/admin/publicar', { form: { back: '/admin' }, maxRedirects: 0 });
    expect(publish.status()).toBe(302);
    expect(publish.headers().location).toContain('/admin/login');
    const upload = await api.post(`/admin/api/productos/${seed().ebook.productId}/archivo`, {
      multipart: { file: { name: 'x.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 intruso') } },
      maxRedirects: 0,
    });
    // Las subidas responden 401 con el aviso: una redirección al inicio de sesión se veía como "subido".
    expect(upload.status()).toBe(401);
    expect(await upload.json()).toEqual({ error: 'Tu sesión se cerró. Entra de nuevo y vuelve a guardar.', code: 'SESSION' });
    const download = await api.get(`/admin/api/productos/${seed().ebook.productId}/archivo`, { maxRedirects: 0 });
    expect(download.status()).toBe(302);
    expect(download.headers().location).toContain('/admin/login');
    await api.dispose();

    expect(await db.stock(v.id)).toBe(stock);
    expect((await mocks.vercelHooks()).length).toBe(hooks);
    expect(await db.userByEmail('intruso@equipo.test')).toBeUndefined();
    expect(await sql`select 1 from invitation where email = 'intruso@equipo.test'`).toHaveLength(0);
  });

  test('la raíz lleva al panel y una ruta desconocida no existe', async () => {
    const api = await panelApi();
    const root = await api.get('/', { maxRedirects: 0 });
    expect(root.status()).toBe(302);
    expect(root.headers().location).toBe('/admin');
    expect((await api.get('/cualquier-cosa', { maxRedirects: 0 })).status()).toBe(404);
    expect((await api.get('/.env', { maxRedirects: 0 })).status()).toBe(404);
    await api.dispose();
  });

  test('no hay registro público de cuentas', async () => {
    const api = await panelApi();
    const email = `colado.${Date.now()}@equipo.test`;
    const res = await api.post('/admin/api/auth/sign-up/email', { data: { email, password: 'Clave-De-Intruso-2026!', name: 'Colado' } });
    expect(res.ok(), `registro: ${res.status()} ${await res.text()}`).toBe(false);
    expect(await db.userByEmail(email)).toBeUndefined();
    await api.dispose();
  });
});

test.describe('contraseña y código', () => {
  test('entrar con contraseña y código lleva al panel; con next, a la página pedida', async ({ page }) => {
    const mark = await auditMark();
    await signIn(page, staff, { next: '/admin/pedidos' });
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/pedidos`);
    await expect(page.getByRole('heading', { name: 'Pedidos', level: 1 })).toBeVisible();
    const logins = await auditSince(mark, 'auth.login');
    expect(logins.length).toBeGreaterThanOrEqual(1);
    expect(logins.every((l) => l.user_id === staff.id && l.entity === 'session')).toBe(true);
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (auditoría). Con la contraseña correcta y SIN haber escrito el código, el panel ya registra
  // "Inició sesión" y manda el correo de "dispositivo nuevo": Better Auth crea una sesión temporal en
  // /sign-in/email (que el plugin de 2FA borra enseguida) y el hook databaseHooks.session.create.after de
  // backend/src/lib/auth.ts la trata como un inicio de sesión real. Quien solo tenga la contraseña deja en
  // Actividad un "Inició sesión" indistinguible de uno verdadero, y su dispositivo queda como "conocido".
  test('la contraseña sola, sin el código, no cuenta como inicio de sesión en el registro', async () => {
    const mark = await auditMark();
    const api = await panelApi();
    const res = await api.post('/admin/api/auth/sign-in/email', { data: { email: staff.email, password: staff.password } });
    expect(((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    // No hay sesión todavía: el panel sigue cerrado para este navegador…
    expect((await api.get('/admin', { maxRedirects: 0 })).status()).toBe(302);
    await api.dispose();
    // …así que el registro no debería decir que alguien entró.
    expect(await auditSince(mark, 'auth.login')).toHaveLength(0);
  });

  test('next no permite salir del panel (redirección abierta)', async ({ browser }) => {
    const evil = ['https://evil.test/robo', '//evil.test/robo', '/\\evil.test', 'javascript:alert(1)', '/admin.evil.test', '/administrador', '/admin/../../salir?x=1', '/admin/pedidos?volver=//evil.test'];
    for (const next of evil) {
      await db.clearRateLimits();
      const page = await pageAs(browser, NO_SESSION, { ip: randomIp() });
      let leaked = false;
      await page.route((url) => url.hostname.endsWith('evil.test'), (route) => {
        leaked = true;
        return route.abort();
      });
      await signIn(page, staff, { next });
      await expect(page, `next=${next}`).toHaveURL(`${ADMIN_ORIGIN}/admin`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(staff.name.split(' ')[0]);
      expect(leaked, `next=${next}`).toBe(false);
      await page.context().close();
    }
  });

  test('contraseña incorrecta: mensaje genérico, no entra y queda registrado', async ({ page, context }) => {
    const mark = await auditMark();
    await signIn(page, { email: staff.email, password: 'no-es-la-clave-123' });
    await expect(errorBox(page)).toHaveText(GENERIC_ERROR);
    await expect(page).toHaveURL(/\/admin\/login/);
    await expect(page.locator('#code-step')).toBeHidden();
    expect((await context.cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
    await page.goto('/admin');
    await expect(page).toHaveURL(/\/admin\/login\?next=/);

    const failed = await auditSince(mark, 'auth.login_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ entity_id: staff.email, user_id: null });
    const [guard] = await sql`select failures, locked_until from login_guard where email = ${staff.email}`;
    expect(guard).toMatchObject({ failures: 1, locked_until: null });
  });

  test('un correo que no existe responde igual que una contraseña errada', async ({ page }) => {
    const ghost = `nadie.${Date.now()}@equipo.test`;
    try {
      await signIn(page, { email: ghost, password: staff.password });
      await expect(errorBox(page)).toHaveText(GENERIC_ERROR);
      await expect(page.locator('#code-step')).toBeHidden();
    } finally {
      await db.clearLoginGuard(ghost);
    }
  });

  test('código incorrecto: no entra; con el correcto sí', async ({ page, context }) => {
    await signIn(page, { email: staff.email, password: staff.password });
    await expect(page.locator('#code-step')).toBeVisible();
    await page.locator('#code-step input[name=code]').fill(wrongTotp(staff.totpSecret));
    await page.locator('#code-step button[type=submit]').click();
    await expect(errorBox(page)).toHaveText('El código no es válido. Revisa la hora del teléfono e inténtalo de nuevo.');
    expect((await context.cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
    // Con la contraseña buena pero sin código, el panel sigue cerrado.
    const blocked = await context.request.get('/admin', { maxRedirects: 0 });
    expect(blocked.status()).toBe(302);

    await page.locator('#code-step input[name=code]').fill(totpCode(staff.totpSecret));
    await page.locator('#code-step button[type=submit]').click();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    const [tf] = await sql`select failed_verification_count from two_factor where user_id = ${staff.id}`;
    expect(tf.failed_verification_count).toBe(0);
  });

  test('un código de respaldo sirve una sola vez', async ({ browser }) => {
    const user = await createStaff('operador', { tag: 'respaldo' });
    try {
      const enter = async (code: string) => {
        await db.clearRateLimits();
        const page = await pageAs(browser, NO_SESSION);
        await signIn(page, { email: user.email, password: user.password });
        await expect(page.locator('#code-step')).toBeVisible();
        await page.getByRole('button', { name: 'Usar un código de respaldo' }).click();
        await expect(page.locator('#code-label')).toHaveText('Código de respaldo');
        await page.locator('#code-step input[name=code]').fill(code);
        await page.locator('#code-step button[type=submit]').click();
        return page;
      };
      const first = await enter(user.backupCodes[0]);
      await expect(first).toHaveURL(`${ADMIN_ORIGIN}/admin`);
      const again = await enter(user.backupCodes[0]);
      await expect(errorBox(again)).toBeVisible();
      await expect(again).toHaveURL(/\/admin\/login/);
      const other = await enter(user.backupCodes[1]);
      await expect(other).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    } finally {
      await removeStaff(user);
    }
  });
});

test.describe('bloqueos por intentos', () => {
  test('cinco contraseñas erradas bloquean la cuenta 15 minutos, aunque después llegue la correcta', async ({ page }) => {
    const api = await panelApi();
    let wrongPassword: unknown;
    for (let i = 0; i < 5; i++) {
      // Cada intento desde una IP distinta: el bloqueo es de la cuenta, no del origen.
      const res = await api.post('/admin/api/auth/sign-in/email', { data: { email: staff.email, password: `clave-errada-${i}` }, headers: { 'x-forwarded-for': randomIp() } });
      expect(res.status(), `intento ${i + 1}`).toBe(401);
      wrongPassword = await res.json();
    }
    const [guard] = await sql<{ failures: number; locked_until: Date }[]>`select failures, locked_until from login_guard where email = ${staff.email}`;
    expect(guard.failures).toBe(5);
    const minutes = (guard.locked_until.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    // Bloqueada: lo dice con claridad (antes respondía "correo o contraseña incorrectos" y parecía que la
    // contraseña estaba mal). Ni con la contraseña correcta entra.
    const LOCKED = 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.';
    await signIn(page, { email: staff.email, password: staff.password });
    await expect(errorBox(page)).toHaveText(LOCKED);
    await expect(page.locator('#code-step')).toBeHidden();
    const good = await api.post('/admin/api/auth/sign-in/email', { data: { email: staff.email, password: staff.password }, headers: { 'x-forwarded-for': randomIp() } });
    expect(good.status()).toBe(429);
    expect(((await good.json()) as { message: string }).message).toBe(LOCKED);

    // El aviso es el mismo para un correo que no existe: no revela qué cuentas hay en el panel.
    const ghost = `no-existe.${Date.now()}@equipo.test`;
    try {
      for (let i = 0; i < 5; i++) {
        const res = await api.post('/admin/api/auth/sign-in/email', { data: { email: ghost, password: `clave-errada-${i}` }, headers: { 'x-forwarded-for': randomIp() } });
        expect(res.status(), `intento ${i + 1} con un correo que no existe`).toBe(401);
        // Responde exactamente lo mismo que con una cuenta real y la contraseña errada.
        expect(await res.json()).toEqual(wrongPassword);
      }
      const sixth = await api.post('/admin/api/auth/sign-in/email', { data: { email: ghost, password: 'otra-clave-mas' }, headers: { 'x-forwarded-for': randomIp() } });
      expect(sixth.status()).toBe(429);
      expect(((await sixth.json()) as { message: string }).message).toBe(LOCKED);
    } finally {
      await db.clearLoginGuard(ghost);
    }

    // Cuando pasa el bloqueo, entrar bien borra la cuenta de fallos.
    await sql`update login_guard set locked_until = now() - interval '1 minute' where email = ${staff.email}`;
    const after = await api.post('/admin/api/auth/sign-in/email', { data: { email: staff.email, password: staff.password }, headers: { 'x-forwarded-for': randomIp() } });
    expect(after.status()).toBe(200);
    expect(await sql`select 1 from login_guard where email = ${staff.email}`).toHaveLength(0);
    await api.dispose();
  });

  test('demasiados intentos seguidos desde la misma IP: pide esperar', async ({ browser }) => {
    const ghost = `fuerza-bruta.${Date.now()}@equipo.test`;
    const page = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    try {
      await page.goto('/admin/login');
      await page.locator('#password-step input[name=email]').fill(ghost);
      for (let i = 0; i < 5; i++) {
        await page.locator('#password-step input[name=password]').fill(`intento-numero-${i}`);
        await page.locator('#password-step button[type=submit]').click();
        await expect(errorBox(page)).toHaveText(GENERIC_ERROR);
        await expect(page.locator('#password-step button[type=submit]')).toBeEnabled();
      }
      await page.locator('#password-step input[name=password]').fill('intento-numero-6');
      await page.locator('#password-step button[type=submit]').click();
      await expect(errorBox(page)).toHaveText('Demasiados intentos. Espera un momento.');
    } finally {
      await db.clearLoginGuard(ghost);
    }
  });

  test('cinco códigos errados bloquean la verificación de la cuenta', async ({ page }) => {
    const api = await panelApi();
    const first = await api.post('/admin/api/auth/sign-in/email', { data: { email: staff.email, password: staff.password } });
    expect(((await first.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    for (let i = 0; i < 5; i++) {
      const res = await api.post('/admin/api/auth/two-factor/verify-totp', { data: { code: wrongTotp(staff.totpSecret) }, headers: { 'x-forwarded-for': randomIp() } });
      expect(res.status(), `código errado ${i + 1}`).toBe(401);
    }
    await api.dispose();
    const [tf] = await sql<{ failed_verification_count: number; locked_until: Date }[]>`select failed_verification_count, locked_until from two_factor where user_id = ${staff.id}`;
    expect(tf.failed_verification_count).toBe(5);
    const minutes = (tf.locked_until.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    // Bloqueada: ni con contraseña y código correctos.
    await db.clearRateLimits();
    await signIn(page, staff);
    await expect(errorBox(page)).toHaveText('Demasiados códigos errados. Espera 15 minutos e inténtalo de nuevo.');
    await expect(page).toHaveURL(/\/admin\/login/);
    const closed = await page.context().request.get('/admin', { maxRedirects: 0 });
    expect(closed.status()).toBe(302);

    // Pasado el bloqueo vuelve a entrar y la cuenta de fallos queda en cero.
    await sql`update two_factor set locked_until = now() - interval '1 minute' where user_id = ${staff.id}`;
    await db.clearRateLimits();
    await signIn(page, staff);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    const [reset] = await sql`select failed_verification_count, locked_until from two_factor where user_id = ${staff.id}`;
    expect(reset).toMatchObject({ failed_verification_count: 0, locked_until: null });
  });
});

test.describe('sesiones', () => {
  test('cerrar sesión: la sesión muere en el servidor y el panel vuelve a pedir acceso', async ({ page, context }) => {
    await signIn(page, staff);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    const stolen = await context.storageState();
    const before = (await sessionsOf(staff.id)).length;

    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/login`);
    expect((await sessionsOf(staff.id)).length).toBe(before - 1);
    await page.goto('/admin/pedidos');
    await expect(page).toHaveURL(/\/admin\/login\?next=/);

    // La cookie vieja ya no sirve aunque alguien la haya copiado.
    const replay = await panelApi({ state: stolen });
    expect((await replay.get('/admin', { maxRedirects: 0 })).status()).toBe(302);
    await replay.dispose();
  });

  test('cerrar sesión solo funciona por POST y desde el propio panel', async () => {
    const api = await apiSignIn(staff);
    const before = (await sessionsOf(staff.id)).length;
    const get = await api.get('/admin/salir', { maxRedirects: 0 });
    expect(get.status()).toBeGreaterThanOrEqual(400);
    // Un formulario en otro sitio no puede cerrar la sesión de nadie.
    const foreign = await api.post('/admin/salir', { form: {}, headers: { origin: 'https://evil.test' }, maxRedirects: 0 });
    expect(foreign.status()).toBe(403);
    expect((await sessionsOf(staff.id)).length).toBe(before);
    expect((await api.get('/admin', { maxRedirects: 0 })).status()).toBe(200);

    const own = await api.post('/admin/salir', { form: {}, maxRedirects: 0 });
    expect(own.status()).toBe(302);
    expect(own.headers().location).toBe('/admin/login');
    expect((await api.get('/admin', { maxRedirects: 0 })).status()).toBe(302);
    await api.dispose();
  });

  // CORREGIDO el 15 dic 2026; así fallaba antes (auditoría). "Cerró sesión" queda en Actividad sin usuario ("—"): el hook `after` de
  // backend/src/lib/auth.ts usa ctx.context.session?.user.id, y en /sign-out Better Auth no carga la sesión
  // en el contexto, así que userId llega vacío. El registro no permite saber quién salió.
  test('el cierre de sesión queda registrado con el usuario que salió', async () => {
    const api = await apiSignIn(staff);
    const mark = await auditMark();
    expect((await api.post('/admin/salir', { form: {}, maxRedirects: 0 })).status()).toBe(302);
    await api.dispose();
    const logouts = await auditSince(mark, 'auth.logout');
    expect(logouts).toHaveLength(1);
    expect(logouts[0].user_id).toBe(staff.id);
  });

  test('"Recordar este navegador": la sesión dura 30 días y no vuelve a pedir el código ahí', async ({ browser }) => {
    const days = (ms: number) => ms / 86_400_000;
    const page = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    const context = page.context();
    const mark = await auditMark();
    await signIn(page, staff, { remember: true });
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);

    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name === SESSION_COOKIE)!;
    expect(days(session.expires * 1000 - Date.now())).toBeGreaterThan(29);
    expect(days(session.expires * 1000 - Date.now())).toBeLessThanOrEqual(30.01);
    expect(session).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
    expect(cookies.find((c) => c.name === TRUST_COOKIE), 'cookie del navegador de confianza').toBeTruthy();
    const rows = await sessionsOf(staff.id);
    expect(days(rows[rows.length - 1].expires_at.getTime() - Date.now())).toBeGreaterThan(29);
    const remembered = await auditSince(mark, 'auth.remember');
    expect(remembered).toHaveLength(1);
    expect(remembered[0].user_id).toBe(staff.id);

    // Sale y vuelve a entrar en el mismo navegador: contraseña sí, código no.
    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/login`);
    await signIn(page, { email: staff.email, password: staff.password });
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    // Sin la casilla esta vez: sesión normal de 30 minutos.
    const normal = (await context.cookies()).find((c) => c.name === SESSION_COOKIE)!;
    expect((normal.expires * 1000 - Date.now()) / 60_000).toBeLessThanOrEqual(30.5);

    // En otro navegador la misma cuenta sí debe escribir el código.
    await db.clearRateLimits();
    const other = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    await signIn(other, { email: staff.email, password: staff.password });
    await expect(other.locator('#code-step')).toBeVisible();
    expect((await other.context().request.get('/admin', { maxRedirects: 0 })).status()).toBe(302);
    await sql`delete from verification where identifier like 'trust-device-%' and value = ${staff.id}`;
  });

  test('sin la casilla, la sesión es de 30 minutos y el navegador no queda de confianza', async ({ page, context }) => {
    await signIn(page, staff);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name === SESSION_COOKIE)!;
    const minutes = (session.expires * 1000 - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30.5);
    expect(cookies.find((c) => c.name === TRUST_COOKIE)).toBeUndefined();
    const rows = await sessionsOf(staff.id);
    expect((rows[rows.length - 1].expires_at.getTime() - Date.now()) / 60_000).toBeLessThanOrEqual(30.5);
  });

  test('una sesión que ya lleva rato no se puede alargar a 30 días, ni desde otro sitio', async () => {
    const api = await apiSignIn(staff);
    const rows = await sessionsOf(staff.id);
    const mine = rows[rows.length - 1];
    const foreign = await api.post('/admin/recordar', { headers: { origin: 'https://evil.test' } });
    expect(foreign.status()).toBe(403);

    // Solo sirve en los primeros 5 minutos tras entrar.
    await sql`update session set created_at = now() - interval '6 minutes' where id = ${mine.id}`;
    const late = await api.post('/admin/recordar');
    expect(late.status()).toBe(409);
    const [after] = await sql<{ expires_at: Date }[]>`select expires_at from session where id = ${mine.id}`;
    expect((after.expires_at.getTime() - Date.now()) / 60_000).toBeLessThanOrEqual(30.5);

    const anon = await panelApi();
    const none = await anon.post('/admin/recordar', { maxRedirects: 0 });
    expect(none.status()).toBe(302);
    await anon.dispose();
    await api.dispose();
  });

  test('una sesión vencida o de más de 12 horas deja de servir', async ({ browser }) => {
    // Vencida por inactividad.
    const idle = await apiSignIn(staff);
    let rows = await sessionsOf(staff.id);
    await sql`update session set expires_at = now() - interval '1 minute' where id = ${rows[rows.length - 1].id}`;
    const res = await idle.get('/admin/pedidos', { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers().location).toBe('/admin/login?next=%2Fadmin%2Fpedidos');
    expect((await callAction(idle, 'orders.addNote', { orderId: '11111111-2222-4333-8444-555555555555', note: 'x' })).status()).toBe(401);
    await idle.dispose();

    // Activa, pero abierta hace 13 horas: tope absoluto.
    await db.clearRateLimits();
    const old = await apiSignIn(staff);
    const oldState = await old.storageState();
    await old.dispose();
    rows = await sessionsOf(staff.id);
    const oldId = rows[rows.length - 1].id;
    await sql`update session set created_at = now() - interval '13 hours' where id = ${oldId}`;
    const page = await pageAs(browser, oldState);
    await page.goto('/admin/pedidos');
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/login?expirada=1`);
    await expect(page.getByText('Tu sesión venció. Vuelve a entrar.')).toBeVisible();
    expect(await sql`select 1 from session where id = ${oldId}`).toHaveLength(0);
  });

  test('entrar desde un dispositivo nuevo manda un aviso por correo', async ({ browser }) => {
    const sentBefore = printedEmails().length;
    const device = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.${Date.now() % 100000} Safari/537.36`;
    const ip = randomIp();
    const context = await browser.newContext({ storageState: NO_SESSION, baseURL: ADMIN_ORIGIN, userAgent: device, extraHTTPHeaders: { 'x-forwarded-for': ip } });
    const page = await context.newPage();
    await signIn(page, staff);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    const mail = await waitForEmail({ to: staff.email, subject: 'Nuevo inicio de sesión en el panel de Blend', after: sentBefore });
    expect(mail.text).toContain('Dispositivo: Chrome en Linux');
    expect(mail.text).toContain(`IP: ${ip}`);
    expect(mail.text).toContain(`${ADMIN_ORIGIN}/admin/cuenta`);

    // El mismo dispositivo ya es conocido: no vuelve a avisar.
    const count = () => printedEmails().filter((e) => e.to === staff.email && e.subject.includes('Nuevo inicio de sesión')).length;
    const known = count();
    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await db.clearRateLimits();
    await signIn(page, staff);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin`);
    await page.goto('/admin/cuenta');
    await expect(page.getByText('Chrome en Linux').first()).toBeVisible();
    expect(count()).toBe(known);
    await context.close();
  });
});

test.describe('cuenta sin 2FA', () => {
  test('con contraseña pero sin activar el 2FA no se ve ni se hace nada en el panel', async ({ browser }) => {
    const rookie = await createStaff('admin', { twoFactor: false, tag: 'sin2fa' });
    try {
      expect((await db.userByEmail(rookie.email))!.two_factor_enabled).not.toBe(true);
      const page = await pageAs(browser, rookie);
      for (const path of ['/admin', '/admin/pedidos', '/admin/productos', '/admin/inventario', '/admin/usuarios', '/admin/actividad', '/admin/cuenta']) {
        await page.goto(path);
        await expect(page, path).toHaveURL(`${ADMIN_ORIGIN}/admin/seguridad/activar`);
      }
      await expect(page.getByRole('heading', { name: 'Activa la verificación en dos pasos' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Pedidos' })).toHaveCount(0);

      // Tampoco llamando directo a las acciones, las subidas o el botón de publicar.
      const v = lata('detox');
      const stock = await db.stock(v.id);
      const hooks = (await mocks.vercelHooks()).length;
      const api = await panelApi({ state: rookie.state });
      // Las acciones que el panel manda por debajo no se redirigen (parecería que guardaron): responden 401.
      const action = await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'restock', quantity: 3 });
      expect(await actionError(action)).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
      const delivery = await callAction(api, 'catalog.saveDelivery', { fee: 1, cities: ['Armenia'] });
      expect(delivery.status()).toBe(401);
      const upload = await api.post(`/admin/api/productos/${seed().ebook.productId}/imagenes`, { multipart: { files: { name: 'foto.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('x') } }, maxRedirects: 0 });
      expect(upload.status()).toBe(401);
      const publish = await api.post('/admin/publicar', { form: { back: '/admin' }, maxRedirects: 0 });
      expect(publish.headers().location).toBe('/admin/seguridad/activar');
      const remember = await api.post('/admin/recordar', { maxRedirects: 0 });
      expect(remember.headers().location).toBe('/admin/seguridad/activar');
      const file = await api.get(`/admin/api/productos/${seed().ebook.productId}/archivo`, { maxRedirects: 0 });
      expect(file.headers().location).toBe('/admin/seguridad/activar');
      await api.dispose();
      expect(await db.stock(v.id)).toBe(stock);
      expect((await db.delivery()).fee).toBe(seed().delivery.fee);
      expect((await mocks.vercelHooks()).length).toBe(hooks);

      // La pantalla de activación explica los errores típicos del primer paso.
      await page.locator('#step-password input[name=password]').fill('123456');
      await page.locator('#step-password').getByRole('button', { name: 'Continuar' }).click();
      await expect(errorBox(page)).toContainText('Eso parece un código de la app');
      await page.locator('#step-password input[name=password]').fill('otra-clave-que-no-es');
      await page.locator('#step-password').getByRole('button', { name: 'Continuar' }).click();
      await expect(errorBox(page)).toHaveText('Esa no es tu contraseña del panel. Escribe la misma con la que iniciaste sesión.');
      // Puede salir sin activar.
      await page.getByRole('button', { name: 'Cerrar sesión' }).click();
      await expect(page).toHaveURL(`${ADMIN_ORIGIN}/admin/login`);
    } finally {
      await removeStaff(rookie);
    }
  });

  test('el 2FA no se puede apagar', async () => {
    const api = await panelApi({ state: staff.state });
    const res = await api.post('/admin/api/auth/two-factor/disable', { data: { password: staff.password } });
    expect(res.status()).toBe(403);
    expect(((await res.json()) as { message: string }).message).toBe('La verificación en dos pasos es obligatoria.');
    expect((await db.userByEmail(staff.email))!.two_factor_enabled).toBe(true);
    expect(await sql`select 1 from two_factor where user_id = ${staff.id}`).toHaveLength(1);
    await api.dispose();
  });
});

test.describe('cabeceras de seguridad', () => {
  const expectPanelHeaders = (h: Record<string, string>, where: string) => {
    expect(h['x-frame-options'], where).toBe('DENY');
    expect(h['x-content-type-options'], where).toBe('nosniff');
    expect(h['referrer-policy'], where).toBe('no-referrer');
    expect(h['cross-origin-opener-policy'], where).toBe('same-origin');
    expect(h['permissions-policy'], where).toContain('camera=()');
    expect(h['x-robots-tag'], where).toContain('noindex');
    expect(h['cache-control'], where).toBe('no-store');
    const csp = h['content-security-policy'];
    expect(csp, where).toContain("default-src 'self'");
    expect(csp, where).toContain("frame-ancestors 'none'");
    expect(csp, where).toContain("form-action 'self'");
    expect(csp, where).toContain("base-uri 'none'");
    expect(csp, where).toContain("object-src 'none'");
    expect(csp, where).toMatch(/script-src 'self'( 'sha256-[^']+')+;/);
    expect(csp, where).not.toContain('unsafe-inline');
    expect(csp, where).not.toContain('unsafe-eval');
    expect(csp, where).not.toMatch(/https?:\/\/(?!localhost)/);
  };

  test('el panel responde con CSP estricta, sin marcos ni caché, y no se indexa', async () => {
    const anon = await panelApi();
    const login = await anon.get('/admin/login');
    expect(login.status()).toBe(200);
    expectPanelHeaders(login.headers(), 'login');
    const redirect = await anon.get('/admin', { maxRedirects: 0 });
    expect(redirect.headers()['x-frame-options'] ?? 'DENY').toBe('DENY');
    await anon.dispose();

    const own = await panelApi({ state: OWNER_STATE });
    for (const path of ['/admin', '/admin/pedidos', '/admin/usuarios', '/admin/cuenta']) {
      const res = await own.get(path);
      expect(res.status(), path).toBe(200);
      expectPanelHeaders(res.headers(), path);
    }
    const robots = await own.get('/robots.txt');
    expect(await robots.text()).toMatch(/Disallow: \//);
    await own.dispose();

    // La API pública también va con cabeceras básicas, y sus cookies no existen.
    const api = await panelApi();
    const catalog = await api.get(`${API_ORIGIN}/api/catalog`);
    expect(catalog.headers()['x-content-type-options']).toBe('nosniff');
    expect(catalog.headers()['x-frame-options']).toBe('DENY');
    expect(catalog.headers()['set-cookie']).toBeUndefined();
    await api.dispose();
  });

  test('las páginas del panel cargan sin violar su propia CSP ni errores de script', async ({ browser }) => {
    const page = await pageAs(browser, OWNER_STATE);
    const problems: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(`${page.url()} → ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`${page.url()} → ${e.message}`));
    const combo = seed().bundles[0];
    const drink = lata('detox');
    const [product] = await sql<{ id: string }[]>`select product_id as id from variant where id = ${drink.id}`;
    for (const path of ['/admin', '/admin/pedidos', '/admin/pedidos?vista=todos', '/admin/productos', `/admin/productos/${product.id}`, `/admin/productos/${seed().ebook.productId}`, `/admin/productos/combos/${combo.id}`, '/admin/inventario', '/admin/entregas', '/admin/usuarios', '/admin/alertas', '/admin/actividad', '/admin/cuenta']) {
      const res = await page.goto(path);
      expect(res!.status(), path).toBe(200);
      await expect(page.locator('main.content h1').first()).toBeVisible();
    }
    expect(problems).toEqual([]);
  });
});
