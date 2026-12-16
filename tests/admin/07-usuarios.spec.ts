// Usuarios del panel: invitaciones, roles, desactivar cuentas y lo que cada rol puede ver y hacer
// (por el menú, entrando directo a las páginas y llamando las acciones a mano).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_ORIGIN, OWNER, TESTS_DIR } from '../setup/env';
import {
  NO_SESSION, STAFF_PASSWORD, actionError, activateTwoFactor, auditMark, auditSince, callAction, catalogSnapshot, createStaff, ensureOwnerState, ownerApi, ownerRow, pageAs,
  panelApi, panelUpload, randomIp, removeStaff, restoreCatalog, restoreStock, seedInvitation, sessionWorks, signIn, staffEmail, stockSnapshot, type CatalogSnapshot, type Staff, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { linksIn, waitForEmail } from '../helpers/log';
import { mocks } from '../helpers/mocks';
import { lata, paidOrder, seed, sixPack } from '../helpers/shop';

const fixture = (name: string) => readFileSync(resolve(TESTS_DIR, 'fixtures', name));
const FORBIDDEN = { status: 403, code: 'FORBIDDEN', message: 'No tienes permiso para esto.' };

let stock: StockSnapshot;
let snapshot: CatalogSnapshot;
const created: string[] = [];
const staff = async (...args: Parameters<typeof createStaff>): Promise<Staff> => {
  const s = await createStaff(...args);
  created.push(s.email);
  return s;
};

test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  snapshot = await catalogSnapshot();
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
// Las cuentas e invitaciones de prueba se borran al terminar cada prueba.
test.afterEach(async () => {
  await removeStaff(...created.splice(0));
});
test.afterAll(async () => {
  await restoreStock(stock);
  await restoreCatalog(snapshot);
});

const section = (page: Page, title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const accountRow = (page: Page, email: string) => section(page, 'Cuentas').locator('tbody tr').filter({ hasText: email });
const pendingRow = (page: Page, email: string) => section(page, 'Invitaciones pendientes').locator('tbody tr').filter({ hasText: email });
const menu = (page: Page, label: string) => page.locator('aside.sidebar nav').getByRole('link', { name: new RegExp(`^${label}`) });
const invitationOf = async (email: string) => (await sql<any[]>`select * from invitation where email = ${email} order by created_at desc`)[0];
const done = (page: Page) => page.locator('main > .alert-ok');
// Lo que afecta a otra persona (anular, cambiar el rol, desactivar) pide confirmación: la acepta y devuelve la pregunta.
const confirming = (page: Page) =>
  new Promise<string>((resolveQuestion) =>
    page.once('dialog', (d) => {
      resolveQuestion(d.message());
      void d.accept();
    }),
  );

async function invite(page: Page, email: string, role: 'owner' | 'admin' | 'operador') {
  await page.goto('/admin/usuarios');
  await section(page, 'Invitar').getByLabel('Correo').fill(email);
  await section(page, 'Invitar').locator('select[name=role]').selectOption(role);
  await page.getByRole('button', { name: 'Enviar invitación' }).click();
}
const invitationLink = async (email: string, after = 0) =>
  linksIn((await waitForEmail({ to: email, subject: 'Te invitaron al panel de Blend', after })).text).find((l) => l.includes('/admin/invitacion/'))!;

test.describe('invitaciones', () => {
  test('invitar por correo: la persona crea su cuenta con el enlace, activa el 2FA y entra con su rol', async ({ page, browser }) => {
    const email = staffEmail('invitada');
    created.push(email);
    const mark = await auditMark();
    await invite(page, email, 'admin');
    await expect(page.locator('.alert-ok')).toHaveText(`Invitación enviada a ${email}.`);
    await expect(pendingRow(page, email)).toContainText('Administración');
    await expect(accountRow(page, email)).toHaveCount(0);
    expect(await auditSince(mark, 'invitation.create')).toMatchObject([{ user_id: (await ownerRow()).id, after: { email, role: 'admin' } }]);

    const mail = await waitForEmail({ to: email, subject: 'Te invitaron al panel de Blend' });
    expect(mail.text).toContain(`${OWNER.name} te invitó al panel de Blend con este acceso: Administración.`);
    const link = linksIn(mail.text).find((l) => l.includes('/admin/invitacion/'))!;
    expect(link.startsWith(`${ADMIN_ORIGIN}/admin/invitacion/`)).toBe(true);
    // En la base solo queda la huella del enlace, nunca el enlace.
    expect(JSON.stringify(await invitationOf(email))).not.toContain(link.split('/').pop()!);

    // La persona invitada abre el enlace en su propio navegador.
    const guest = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    await guest.goto(link);
    await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Crea tu cuenta');
    await expect(guest.getByText(`Para ${email} · tu acceso será «Administración»: productos, pedidos, inventario y reembolsos.`)).toBeVisible();
    await guest.getByLabel('Tu nombre').fill('Inés Invitada');
    await guest.getByLabel('Contraseña (mínimo 12 caracteres)').fill(STAFF_PASSWORD);
    await guest.getByLabel('Repite la contraseña').fill(STAFF_PASSWORD);
    await guest.getByRole('button', { name: 'Crear cuenta' }).click();
    await expect(guest).toHaveURL(/\/admin\/login\?bienvenida=/);
    expect(await db.userByEmail(email)).toMatchObject({ role: 'admin', disabled: false });
    expect((await invitationOf(email)).accepted_at).toBeTruthy();

    // Entra con su contraseña: antes de ver nada tiene que activar la verificación en dos pasos.
    await signIn(guest, { email, password: STAFF_PASSWORD });
    const { secret, backupCodes } = await activateTwoFactor(guest, STAFF_PASSWORD);
    expect(backupCodes).toHaveLength(10);
    await expect(guest.locator('aside.sidebar .me-text')).toContainText('Inés Invitada');
    await expect(guest.locator('aside.sidebar .me-text')).toContainText('Administración · Mi cuenta');
    await expect(menu(guest, 'Productos')).toBeVisible();
    await expect(menu(guest, 'Usuarios')).toHaveCount(0);
    expect((await db.userByEmail(email))!.two_factor_enabled).toBe(true);
    const account = (await db.userByEmail(email))!;
    expect(await auditSince(mark, 'invitation.accept')).toMatchObject([{ user_id: account.id, entity_id: account.id, after: { email, role: 'admin' } }]);

    // El enlace sirvió una sola vez.
    await guest.context().clearCookies();
    await guest.goto(link);
    await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Invitación no válida');
    // Y con su código vuelve a entrar.
    await signIn(guest, { email, password: STAFF_PASSWORD, totpSecret: secret });
    await expect(guest).toHaveURL(/\/admin\/?$/);
    await guest.context().close();

    // La cuenta principal ya la ve entre las cuentas, con la verificación en dos pasos, y la invitación dejó de estar pendiente.
    await page.goto('/admin/usuarios');
    await expect(accountRow(page, email)).toContainText('Inés Invitada');
    await expect(accountRow(page, email).locator('.badge-ok')).toHaveText('Dos pasos activa');
    await expect(accountRow(page, email)).toContainText('Activa');
    await expect(pendingRow(page, email)).toHaveCount(0);
  });

  test('una invitación revocada, vencida o reemplazada por otra deja de servir', async ({ page, browser }) => {
    const guest = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    const expectInvalid = async (url: string) => {
      await guest.goto(url);
      await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Invitación no válida');
      await expect(guest.getByRole('button', { name: 'Crear cuenta' })).toHaveCount(0);
    };
    const tryAccept = async (token: string) => {
      const api = await panelApi();
      const res = await api.post(`/admin/invitacion/${token}?_action=acceptInvite`, { form: { token, name: 'Intrusa', password: STAFF_PASSWORD, confirm: STAFF_PASSWORD }, maxRedirects: 0 });
      await api.dispose();
      return res.status();
    };

    // Revocada desde el panel.
    const revoked = staffEmail('revocada');
    created.push(revoked);
    const first = await seedInvitation(revoked, 'operador');
    const mark = await auditMark();
    await page.goto('/admin/usuarios');
    const asked = confirming(page);
    await pendingRow(page, revoked).getByRole('button', { name: 'Anular invitación' }).click();
    expect(await asked).toBe(`¿Anular la invitación de ${revoked}? El enlace que recibió dejará de servir.`);
    await expect(done(page)).toHaveText(`Invitación de ${revoked} anulada: el enlace que recibió ya no sirve.`);
    await expect(pendingRow(page, revoked)).toHaveCount(0);
    expect(await auditSince(mark, 'invitation.revoke')).toMatchObject([{ entity_id: first.id, user_id: (await ownerRow()).id }]);
    await expectInvalid(first.url);
    expect(await tryAccept(first.token)).not.toBe(302);

    // Vencida (pasaron las 24 horas).
    const expired = staffEmail('vencida');
    created.push(expired);
    const old = await seedInvitation(expired, 'admin');
    await sql`update invitation set expires_at = now() - interval '1 minute' where id = ${old.id}`;
    await expectInvalid(old.url);
    expect(await tryAccept(old.token)).not.toBe(302);
    await page.reload();
    await expect(pendingRow(page, expired)).toHaveCount(0);

    // Reemplazada: invitar de nuevo al mismo correo anula el enlace anterior.
    const twice = staffEmail('repetida');
    created.push(twice);
    await invite(page, twice, 'operador');
    await expect(page.locator('.alert-ok')).toHaveText(`Invitación enviada a ${twice}.`);
    const linkA = await invitationLink(twice);
    await invite(page, twice, 'admin');
    await expect(page.locator('.alert-ok')).toHaveText(`Invitación enviada a ${twice}.`);
    await expect(pendingRow(page, twice)).toHaveCount(1);
    await expect(pendingRow(page, twice)).toContainText('Administración');
    await expect.poll(async () => invitationLink(twice)).not.toBe(linkA);
    const linkB = await invitationLink(twice);
    await expectInvalid(linkA);
    await guest.goto(linkB);
    await expect(guest.getByText(`Para ${twice} · tu acceso será «Administración»`)).toBeVisible();
    // Un enlace inventado tampoco sirve.
    await expectInvalid(`${ADMIN_ORIGIN}/admin/invitacion/${'x'.repeat(43)}`);

    for (const email of [revoked, expired]) expect(await db.userByEmail(email)).toBeUndefined();
    await guest.context().close();
  });

  test('no se invita a un correo que ya tiene cuenta ni con datos inválidos; al crear la cuenta se validan nombre y contraseña', async ({ page, browser }) => {
    await invite(page, OWNER.email, 'admin');
    await expect(page.locator('.alert-bad')).toHaveText('Ese correo ya tiene una cuenta.');
    // Tampoco escrito con mayúsculas.
    await invite(page, OWNER.email.toUpperCase(), 'admin');
    await expect(page.locator('.alert-bad')).toHaveText('Ese correo ya tiene una cuenta.');
    expect(await sql`select 1 from invitation where email = ${OWNER.email}`).toHaveLength(0);

    const api = await ownerApi();
    expect((await callAction(api, 'invite', { email: 'no-es-un-correo', role: 'admin' })).status()).toBe(400);
    expect((await callAction(api, 'invite', { email: staffEmail('rol-raro'), role: 'superadmin' })).status()).toBe(400);
    await api.dispose();

    // El correo se guarda en minúsculas.
    const mixed = staffEmail('Mayus');
    created.push(mixed.toLowerCase());
    await invite(page, mixed.toUpperCase(), 'operador');
    await expect(page.locator('.alert-ok')).toHaveText(`Invitación enviada a ${mixed.toLowerCase()}.`);

    // Al aceptar: las contraseñas deben coincidir (y la cuenta no se crea a medias).
    const email = staffEmail('validacion');
    created.push(email);
    const invitation = await seedInvitation(email, 'operador');
    const guest = await pageAs(browser, NO_SESSION, { ip: randomIp() });
    await guest.goto(invitation.url);
    await guest.getByLabel('Tu nombre').fill('Vale Validación');
    await guest.getByLabel('Contraseña (mínimo 12 caracteres)').fill(STAFF_PASSWORD);
    await guest.getByLabel('Repite la contraseña').fill(`${STAFF_PASSWORD}x`);
    await guest.getByRole('button', { name: 'Crear cuenta' }).click();
    await expect(guest.getByText('Las contraseñas no coinciden.')).toBeVisible();
    await guest.context().close();

    // Saltándose el formulario: contraseña corta o nombre vacío tampoco pasan.
    const raw = await panelApi();
    const accept = async (fields: Record<string, string>) => {
      const res = await raw.post(`/admin/invitacion/${invitation.token}?_action=acceptInvite`, {
        form: { token: invitation.token, name: 'Vale Validación', password: STAFF_PASSWORD, confirm: STAFF_PASSWORD, ...fields },
        maxRedirects: 0,
      });
      return { status: res.status(), html: await res.text() };
    };
    const short = await accept({ password: 'corta-123', confirm: 'corta-123' });
    expect(short.status).not.toBe(302);
    expect(short.html).toContain('La contraseña debe tener al menos 12 caracteres.');
    expect((await accept({ name: ' ' })).html).toContain('Escribe tu nombre.');
    expect(await db.userByEmail(email)).toBeUndefined();
    expect((await invitationOf(email)).accepted_at).toBeNull();
    // Con datos buenos la misma invitación sigue sirviendo.
    expect((await accept({})).status).toBe(302);
    expect(await db.userByEmail(email)).toMatchObject({ role: 'operador' });
    await raw.dispose();
  });
});

test.describe('cuentas', () => {
  test('cambiar el rol de una cuenta aplica de inmediato, también a su sesión ya abierta', async ({ page, browser }) => {
    const ada = await staff('admin', { name: 'Ada Cambiante' });
    const hers = await pageAs(browser, ada);
    await hers.goto('/admin/productos');
    await expect(hers.getByRole('heading', { level: 1 })).toHaveText('Productos');

    const mark = await auditMark();
    await page.goto('/admin/usuarios');
    await accountRow(page, ada.email).getByLabel('Rol de Ada Cambiante').selectOption('operador');
    const asked = confirming(page);
    await accountRow(page, ada.email).getByRole('button', { name: 'Guardar' }).click();
    // Antes de cambiarlo pregunta, y dice con palabras qué va a poder usar esa persona.
    expect(await asked).toBe('¿Cambiar el rol de Ada Cambiante a «Ayudante»? Podrá usar pedidos y entregas.');
    await expect(done(page)).toHaveText('Ada Cambiante ahora tiene el rol «Ayudante»: puede usar pedidos y entregas.');
    await expect(accountRow(page, ada.email).getByLabel('Rol de Ada Cambiante')).toHaveValue('operador');
    expect((await db.userByEmail(ada.email))!.role).toBe('operador');
    expect(await auditSince(mark, 'user.role')).toMatchObject([{ user_id: (await ownerRow()).id, entity_id: ada.id, before: { role: 'admin' }, after: { role: 'operador' } }]);

    // Sin cerrar sesión ya no puede entrar a productos ni ve el menú.
    const denied = await hers.goto('/admin/productos');
    expect(denied!.status()).toBe(403);
    // La página de "sin permiso" conserva el menú, dice por qué y ofrece volver.
    await expect(hers.getByRole('heading', { level: 1 })).toHaveText('No tienes permiso para ver esta página');
    await expect(hers.locator('main')).toContainText('Tu cuenta es de tipo «Ayudante» y esta parte del panel no está incluida.');
    await expect(hers.locator('main').getByRole('link', { name: 'Volver al inicio' })).toHaveAttribute('href', '/admin');
    await expect(menu(hers, 'Pedidos')).toBeVisible();
    await hers.goto('/admin');
    await expect(menu(hers, 'Pedidos')).toBeVisible();
    await expect(menu(hers, 'Productos')).toHaveCount(0);

    // Subirla a owner le abre la gestión de usuarios.
    await accountRow(page, ada.email).getByLabel('Rol de Ada Cambiante').selectOption('owner');
    const askedAgain = confirming(page);
    await accountRow(page, ada.email).getByRole('button', { name: 'Guardar' }).click();
    expect(await askedAgain).toBe('¿Cambiar el rol de Ada Cambiante a «Cuenta principal»? Podrá usar todo, incluidos los usuarios.');
    await expect(accountRow(page, ada.email).getByLabel('Rol de Ada Cambiante')).toHaveValue('owner');
    await hers.goto('/admin/usuarios');
    await expect(hers.getByRole('heading', { level: 1 })).toHaveText('Usuarios');
    await expect(accountRow(hers, ada.email)).toContainText('(tú)');
    await hers.context().close();
  });

  test('desactivar una cuenta cierra sus sesiones y le impide entrar; al reactivarla vuelve a entrar', async ({ page, browser }) => {
    const oscar = await staff('operador', { name: 'Óscar Saliente' });
    const his = await pageAs(browser, oscar, { ip: randomIp() });
    await his.goto('/admin/pedidos');
    await expect(his.getByRole('heading', { level: 1 })).toHaveText('Pedidos');
    expect((await sql`select 1 from session where user_id = ${oscar.id}`).length).toBeGreaterThan(0);

    const mark = await auditMark();
    await page.goto('/admin/usuarios');
    const asked = confirming(page);
    await accountRow(page, oscar.email).getByRole('button', { name: 'Desactivar' }).click();
    expect(await asked).toBe('¿Desactivar la cuenta de Óscar Saliente? Se cierran sus sesiones y no podrá entrar hasta que la reactives.');
    await expect(done(page)).toHaveText('Cuenta de Óscar Saliente desactivada: se cerraron sus sesiones y ya no puede entrar al panel.');
    await expect(accountRow(page, oscar.email).locator('.badge-bad')).toHaveText('Desactivada');
    await expect(accountRow(page, oscar.email).getByRole('button', { name: 'Reactivar' })).toBeVisible();
    expect(await db.userByEmail(oscar.email)).toMatchObject({ disabled: true });
    expect(await sql`select 1 from session where user_id = ${oscar.id}`).toHaveLength(0);
    expect(await auditSince(mark, 'user.disable')).toMatchObject([{ user_id: (await ownerRow()).id, entity_id: oscar.id }]);

    // Su sesión abierta muere en el acto y sus acciones dejan de funcionar.
    await his.goto('/admin/pedidos');
    await expect(his).toHaveURL(/\/admin\/login\?next=/);
    expect(await sessionWorks(oscar.state)).toBe(false);
    const stale = await panelApi({ state: oscar.state });
    expect((await callAction(stale, 'orders.addNote', { orderId: '00000000-0000-4000-8000-000000000000', note: 'hola' })).status()).toBe(401);
    await stale.dispose();

    // Con su contraseña y su código correctos tampoco entra.
    await signIn(his, { email: oscar.email, password: oscar.password });
    await expect(his.locator('#error')).toBeVisible();
    await expect(his.locator('#code-step')).toBeHidden();
    await expect(his).toHaveURL(/\/admin\/login/);
    expect(await sql`select 1 from session where user_id = ${oscar.id}`).toHaveLength(0);

    const askedBack = confirming(page);
    await accountRow(page, oscar.email).getByRole('button', { name: 'Reactivar' }).click();
    expect(await askedBack).toBe('¿Reactivar la cuenta de Óscar Saliente? Podrá volver a entrar al panel.');
    await expect(done(page)).toContainText('Cuenta de Óscar Saliente reactivada');
    await expect(accountRow(page, oscar.email)).toContainText('Activa');
    await expect(accountRow(page, oscar.email).getByRole('button', { name: 'Desactivar' })).toBeVisible();
    expect(await auditSince(mark, 'user.enable')).toMatchObject([{ entity_id: oscar.id }]);
    await db.clearRateLimits();
    await db.clearLoginGuard(oscar.email);
    await signIn(his, oscar);
    await expect(his).toHaveURL(/\/admin\/?$/);
    await his.context().close();
  });

  test('nadie puede cambiar su propio rol ni desactivarse a sí mismo', async ({ page }) => {
    const me = await ownerRow();
    await page.goto('/admin/usuarios');
    const mine = accountRow(page, OWNER.email);
    await expect(mine).toContainText('(tú)');
    await expect(mine).toContainText('Cuenta principal');
    await expect(mine.getByRole('combobox')).toHaveCount(0);
    await expect(mine.getByRole('button')).toHaveCount(0);

    const api = await ownerApi();
    expect(await actionError(await callAction(api, 'changeRole', { userId: me.id, role: 'operador' }))).toEqual({ status: 400, code: 'BAD_REQUEST', message: 'No puedes cambiar tu propio rol.' });
    expect(await actionError(await callAction(api, 'setDisabled', { userId: me.id, disabled: 'true' }))).toEqual({ status: 400, code: 'BAD_REQUEST', message: 'No puedes desactivar tu propia cuenta.' });
    expect(await actionError(await callAction(api, 'changeRole', { userId: 'no-existe', role: 'admin' }))).toMatchObject({ status: 404 });
    expect(await actionError(await callAction(api, 'changeRole', { userId: me.id, role: 'jefe' }))).toMatchObject({ status: 400 });
    await api.dispose();
    expect(await db.userByEmail(OWNER.email)).toMatchObject({ role: 'owner', disabled: false });
  });
});

test.describe('permisos por rol', () => {
  // Todo lo que cambia el catálogo, el inventario, las alertas o los usuarios, con datos válidos
  // (los inválidos se rechazan antes de mirar el permiso y no probarían nada).
  async function productPayload(slug: string) {
    const [p] = await sql<any[]>`select * from product where slug = ${slug}`;
    const variants = await sql<any[]>`select * from variant where product_id = ${p.id} order by sort_order`;
    const images = await sql<any[]>`select * from product_image where product_id = ${p.id} order by sort_order`;
    return {
      id: p.id, slug: p.slug, status: p.status, name: 'Cambiado sin permiso', sortOrder: p.sort_order, headline: p.headline, description: p.description,
      seoDescription: p.seo_description, line: p.line, volume: p.volume, flavorColor: p.flavor_color, ingredients: p.ingredients, extras: p.extras, badges: p.badges,
      provisionalImages: p.provisional_images, subtitle: null, pages: null, format: null, summary: null, includes: [], toc: [], faq: [], coverColor: null, coverInk: null,
      variants: variants.map((v) => ({ id: v.id, name: v.name, sku: v.sku ?? '', price: 1, trackStock: v.track_stock, stockSeen: v.stock, stock: v.stock, lowStock: v.low_stock, active: v.active })),
      images: images.map((i) => ({ id: i.id, role: i.role, alt: i.alt, focus: i.focus, fit: i.fit })),
    };
  }
  const bundlePayload = () => {
    const b = sixPack();
    return { id: b.id, name: b.name, slug: b.slug, description: '', size: b.size, pricing: 'fixed', price: 1, active: true, featured: false, sortOrder: 0, variants: b.variantIds.map((variantId) => ({ variantId })) };
  };
  // Huella de todo lo que esas acciones podrían cambiar.
  const fingerprint = async () =>
    (
      await sql<{ h: string }[]>`
        select md5(string_agg(x, '|' order by x)) as h from (
          select to_jsonb(p)::text as x from product p union all select to_jsonb(v)::text from variant v
          union all select to_jsonb(i)::text from product_image i union all select to_jsonb(b)::text from bundle b
          union all select to_jsonb(bv)::text from bundle_variant bv union all select to_jsonb(s)::text from setting s where key = 'delivery'
          union all select id || role || disabled::text from "user" union all select to_jsonb(inv)::text from invitation inv
          union all select to_jsonb(c)::text from telegram_chat c
        ) q`
    )[0].h;
  const ANY_ID = '00000000-0000-4000-8000-000000000000';
  const uploads = (state: Staff['state']) => [
    panelUpload(`/admin/api/productos/${seed().ebook.productId}/archivo`, [{ field: 'file', name: 'ebook.pdf', type: 'application/pdf', body: fixture('ebook.pdf') }], { state }),
    panelUpload(`/admin/api/productos/${seed().ebook.productId}/imagenes`, [{ field: 'files', name: 'foto.jpg', type: 'image/jpeg', body: fixture('foto.jpg') }], { state }),
    panelUpload(`/admin/api/combos/${sixPack().id}/imagen`, [{ field: 'file', name: 'foto.jpg', type: 'image/jpeg', body: fixture('foto.jpg') }], { state }),
  ];
  const status = async (api: APIRequestContext, path: string) => (await api.get(path, { maxRedirects: 0 })).status();

  test('el operador solo maneja pedidos: ni el menú, ni las páginas, ni las acciones le dejan tocar nada más', async ({ browser, request }) => {
    const oscar = await staff('operador', { name: 'Óscar Operador' });
    const owner = await ownerRow();
    const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }, { variantId: seed().ebook.variantId, qty: 1 }] });
    // Hay cambios sin publicar: el botón de publicar existe para quien puede usarlo.
    await sql`insert into setting (key, value) values ('catalog_changed_at', ${sql.json(new Date().toISOString())}) on conflict (key) do update set value = excluded.value`;

    const his = await pageAs(browser, oscar);
    await his.goto('/admin');
    await expect(menu(his, 'Inicio')).toBeVisible();
    await expect(menu(his, 'Pedidos')).toBeVisible();
    for (const hiddenLink of ['Productos', 'Inventario', 'Domicilio', 'Alertas', 'Usuarios', 'Actividad']) await expect(menu(his, hiddenLink), hiddenLink).toHaveCount(0);
    await expect(his.getByRole('button', { name: 'Publicar cambios' })).toHaveCount(0);
    await expect(his.locator('aside.sidebar .me-text')).toContainText('Ayudante · Mi cuenta');

    const api = await panelApi({ state: oscar.state });
    for (const path of ['/admin', '/admin/pedidos', `/admin/pedidos/${order.id}`, '/admin/cuenta']) expect(await status(api, path), path).toBe(200);
    const [anyProduct] = await sql<{ id: string }[]>`select id from product where slug = 'detox'`;
    for (const path of ['/admin/productos', `/admin/productos/${anyProduct.id}`, `/admin/productos/combos/${sixPack().id}`, '/admin/inventario', '/admin/entregas', '/admin/usuarios', '/admin/alertas', '/admin/actividad']) {
      expect(await status(api, path), path).toBe(403);
    }

    // En el pedido puede trabajar la entrega y dejar notas, pero no ve el reembolso.
    await his.goto(`/admin/pedidos/${order.id}`);
    await expect(his.getByRole('heading', { level: 1 })).toHaveText(order.number);
    await expect(his.getByRole('button', { name: 'Reembolsar total' })).toHaveCount(0);
    expect(await actionError(await callAction(api, 'orders.addNote', { orderId: order.id, note: 'Nota del operador' }))).toBeNull();
    expect(await actionError(await callAction(api, 'orders.setFulfillment', { orderId: order.id, fulfillment: 'preparing' }))).toBeNull();
    expect((await db.order(order.id)).fulfillment).toBe('preparing');

    const before = await fingerprint();
    const hooks = (await mocks.vercelHooks()).length;
    const refunds = (await mocks.state()).calls.filter((c) => c.path.includes('refund')).length;
    const mark = await auditMark();
    const forbidden: [string, Record<string, unknown>, boolean?][] = [
      ['orders.refund', { orderId: order.id, restock: 'on' }],
      ['catalog.createProduct', { type: 'drink', name: 'Sin permiso' }],
      ['catalog.saveProduct', await productPayload('detox'), true],
      ['catalog.createBundle', { name: 'Combo sin permiso' }],
      ['catalog.saveBundle', bundlePayload(), true],
      ['catalog.adjustStock', { variantId: lata('detox').id, mode: 'set', quantity: 0 }],
      ['catalog.saveDelivery', { fee: 0, cities: ['Armenia'] }],
      ['invite', { email: staffEmail('colado'), role: 'owner' }],
      ['revokeInvite', { id: ANY_ID }],
      ['changeRole', { userId: oscar.id, role: 'owner' }],
      ['changeRole', { userId: owner.id, role: 'operador' }],
      ['setDisabled', { userId: owner.id, disabled: 'true' }],
      ['alerts.linkCode', {}],
      ['alerts.reconnect', {}],
      ['alerts.test', { id: ANY_ID }],
      ['alerts.setEnabled', { id: ANY_ID, enabled: 'false' }],
      ['alerts.remove', { id: ANY_ID }],
    ];
    for (const [name, input, json] of forbidden) {
      expect(await actionError(await callAction(api, name, input, { json })), `${name} ${JSON.stringify(input).slice(0, 80)}`).toEqual(FORBIDDEN);
    }
    // Archivos: ni subir, ni bajar el PDF de un e-book, ni quitar fotos, ni publicar la web.
    for (const res of await Promise.all(uploads(oscar.state))) expect(res).toEqual({ status: 403, body: { error: 'Sin permiso.' } });
    expect(await status(api, `/admin/api/productos/${seed().ebook.productId}/archivo`)).toBe(403);
    expect((await api.delete(`/admin/api/combos/${sixPack().id}/imagen`)).status()).toBe(403);
    expect((await api.post('/admin/publicar', { form: { back: '/admin' }, maxRedirects: 0 })).status()).toBe(403);

    expect(await fingerprint()).toBe(before);
    expect((await db.order(order.id)).status).toBe('paid');
    expect((await mocks.vercelHooks()).length).toBe(hooks);
    expect((await mocks.state()).calls.filter((c) => c.path.includes('refund')).length).toBe(refunds);
    expect((await db.userByEmail(oscar.email))!.role).toBe('operador');
    // Nada de lo rechazado quedó anotado como hecho.
    expect((await auditSince(mark)).filter((l) => l.user_id === oscar.id)).toHaveLength(0);
    await api.dispose();
    await his.context().close();
  });

  test('el admin maneja catálogo, inventario, alertas, actividad y reembolsos, pero no usuarios', async ({ browser }) => {
    const ada = await staff('admin', { name: 'Ada Admin' });
    const owner = await ownerRow();
    const hers = await pageAs(browser, ada);
    await hers.goto('/admin');
    for (const link of ['Inicio', 'Pedidos', 'Productos', 'Inventario', 'Domicilio', 'Alertas', 'Actividad']) await expect(menu(hers, link), link).toBeVisible();
    await expect(menu(hers, 'Usuarios')).toHaveCount(0);

    const api = await panelApi({ state: ada.state });
    for (const path of ['/admin/pedidos', '/admin/productos', `/admin/productos/combos/${sixPack().id}`, '/admin/inventario', '/admin/entregas', '/admin/alertas', '/admin/actividad', '/admin/cuenta']) {
      expect(await status(api, path), path).toBe(200);
    }
    expect(await status(api, '/admin/usuarios')).toBe(403);
    const denied = await hers.goto('/admin/usuarios');
    expect(denied!.status()).toBe(403);
    await expect(hers.getByRole('heading', { level: 1 })).toHaveText('No tienes permiso para ver esta página');
    await expect(hers.locator('main')).toContainText('Tu cuenta es de tipo «Administración» y esta parte del panel no está incluida.');

    const before = await fingerprint();
    for (const [name, input] of [
      ['invite', { email: staffEmail('colado'), role: 'owner' }],
      ['revokeInvite', { id: ANY_ID }],
      ['changeRole', { userId: ada.id, role: 'owner' }],
      ['changeRole', { userId: owner.id, role: 'operador' }],
      ['setDisabled', { userId: owner.id, disabled: 'true' }],
    ] as const) {
      expect(await actionError(await callAction(api, name, input)), name).toEqual(FORBIDDEN);
    }
    // Tampoco puede subirse el rol por la API de su propia cuenta.
    const escalate = await api.post('/admin/api/auth/update-user', { data: { role: 'owner' } });
    expect(escalate.ok()).toBe(false);
    expect(await fingerprint()).toBe(before);
    expect((await db.userByEmail(ada.email))!.role).toBe('admin');

    // Lo que sí le toca pasa el control de permisos (la respuesta ya es del propio trámite, no un 403).
    expect(await actionError(await callAction(api, 'orders.refund', { orderId: ANY_ID, restock: 'on' }))).toMatchObject({ status: 404, message: 'El pedido no existe.' });
    expect(await actionError(await callAction(api, 'alerts.remove', { id: ANY_ID }))).toMatchObject({ status: 404, message: 'Ese chat ya no existe.' });
    const v = lata('detox');
    const units = await db.stock(v.id);
    expect(await actionError(await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'restock', quantity: 1, note: 'Prueba de permisos' }))).toBeNull();
    expect(await db.stock(v.id)).toBe(units + 1);
    expect(await actionError(await callAction(api, 'catalog.adjustStock', { variantId: v.id, mode: 'shrink', quantity: 1, note: 'Prueba de permisos' }))).toBeNull();
    expect(await status(api, `/admin/api/productos/${seed().ebook.productId}/archivo`)).toBe(302);
    await api.dispose();
    await hers.context().close();
  });

  test('cada quien solo puede cerrar sus propias sesiones', async () => {
    const oscar = await staff('operador');
    const [mine] = await sql<{ id: string }[]>`select s.id from session s join "user" u on u.id = s.user_id where u.email = ${OWNER.email} order by s.created_at desc limit 1`;
    const api = await panelApi({ state: oscar.state });
    await callAction(api, 'revokeSession', { id: mine.id });
    await api.dispose();
    expect(await sql`select 1 from session where id = ${mine.id}`).toHaveLength(1);
    await ensureOwnerState();
    const check = await ownerApi();
    expect((await check.get('/admin/usuarios', { maxRedirects: 0 })).status()).toBe(200);
    await check.dispose();
  });
});
