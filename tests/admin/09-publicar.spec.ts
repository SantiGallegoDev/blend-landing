// "Publicar cambios": el botón aparece cuando el catálogo cambió, dispara el build de la web
// (el hook de Vercel es el simulador) y avisa del resultado.
import { expect, test, type Page } from '@playwright/test';
import { actionError, auditMark, auditSince, callAction, catalogSnapshot, ensureOwnerState, ownerApi, ownerRow, panelApi, restoreCatalog, type CatalogSnapshot } from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { mocks } from '../helpers/mocks';

const PUBLISHING = 'Publicando: la web se actualiza en 1 o 2 minutos.';
const PUBLISH_FAILED = 'No se pudo publicar: la web no respondió. Tus cambios siguen guardados. Inténtalo de nuevo en un momento.';
let snapshot: CatalogSnapshot;
test.beforeAll(async () => {
  await ensureOwnerState();
  snapshot = await catalogSnapshot();
});
// "Hay cambios sin publicar" y la fecha de la última publicación vuelven a como estaban.
test.afterEach(async () => {
  await restoreCatalog(snapshot);
});

const publishButton = (page: Page) => page.getByRole('button', { name: 'Publicar cambios' });
const setSetting = (key: string, value: string) => sql`insert into setting (key, value) values (${key}, ${sql.json(value)}) on conflict (key) do update set value = excluded.value`;
const setting = async (key: string) => (await sql<{ value: string }[]>`select value from setting where key = ${key}`)[0]?.value;
// Un cambio real de catálogo hecho desde el panel: guardar el domicilio (con los mismos valores).
async function touchCatalog() {
  const d = await db.delivery();
  const api = await ownerApi();
  expect(await actionError(await callAction(api, 'catalog.saveDelivery', { fee: d.fee, cities: d.cities, ...(d.note ? { note: d.note } : {}) }))).toBeNull();
  await api.dispose();
}

test('tras un cambio en el catálogo aparece "Publicar cambios"; al usarlo se dispara la publicación una vez y el botón desaparece', async ({ page }) => {
  // Punto de partida: todo publicado.
  await setSetting('catalog_changed_at', new Date(Date.now() - 60_000).toISOString());
  await setSetting('published_at', new Date().toISOString());
  await page.goto('/admin/productos');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Productos');
  await expect(publishButton(page)).toHaveCount(0);

  await touchCatalog();
  await page.reload();
  await expect(publishButton(page)).toBeVisible();
  // Se ofrece en cualquier página del panel y devuelve a la misma.
  await page.goto('/admin/inventario');
  await expect(publishButton(page)).toBeVisible();

  const hooks = (await mocks.vercelHooks()).length;
  const mark = await auditMark();
  const publishedBefore = await setting('published_at');
  await publishButton(page).click();
  await expect(page).toHaveURL(/\/admin\/inventario\?publicado=1$/);
  await expect(page.locator('main .alert-ok')).toHaveText(PUBLISHING);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inventario');
  await expect(publishButton(page)).toHaveCount(0);

  expect((await mocks.vercelHooks()).length).toBe(hooks + 1);
  expect((await setting('published_at')) > publishedBefore).toBe(true);
  expect(await auditSince(mark, 'site.publish')).toMatchObject([{ user_id: (await ownerRow()).id, after: { message: PUBLISHING } }]);

  // Otro cambio vuelve a dejar algo por publicar.
  await touchCatalog();
  await page.goto('/admin');
  await expect(publishButton(page)).toBeVisible();
});

test('publicar exige sesión y venir del propio panel, y después solo vuelve a páginas del panel', async () => {
  const api = await ownerApi();
  const hooks = async () => (await mocks.vercelHooks()).length;
  let expected = await hooks();
  for (const [back, target] of [
    ['/admin/pedidos', '/admin/pedidos'],
    ['', '/admin'],
    ['https://evil.test/', '/admin'],
    ['//evil.test', '/admin'],
    ['/admin/../../evil', '/admin'],
    ['/admin@evil.test', '/admin'],
    ['/otra-parte', '/admin'],
  ]) {
    const res = await api.post('/admin/publicar', { form: { back }, maxRedirects: 0 });
    expect(res.status(), back).toBe(302);
    expect(res.headers().location, back).toBe(`${target}?publicado=1`);
    expect(await hooks()).toBe(++expected);
  }

  // Desde otro sitio web, sin sesión o con GET no se publica nada.
  expect((await api.post('/admin/publicar', { form: { back: '/admin' }, headers: { origin: 'http://evil.test' }, maxRedirects: 0 })).status()).toBe(403);
  expect((await api.get('/admin/publicar', { maxRedirects: 0 })).ok()).toBe(false);
  await api.dispose();
  const anonymous = await panelApi();
  const res = await anonymous.post('/admin/publicar', { form: { back: '/admin' }, maxRedirects: 0 });
  expect(res.status()).toBe(302);
  expect(res.headers().location).toContain('/admin/login');
  await anonymous.dispose();
  expect(await hooks()).toBe(expected);
});

// P9 de la auditoría del 15 dic 2026: si la web falla o no contesta al publicar, el panel no se queda
// en una página de error: vuelve a donde estaba con el aviso, deja el intento en Actividad y permite reintentar.
test('si la web responde con error al publicar, el panel vuelve con el aviso, lo deja registrado y se puede reintentar', async ({ page }) => {
  await setSetting('published_at', new Date(Date.now() - 60_000).toISOString());
  await touchCatalog();
  await page.goto('/admin/inventario');
  const hooks = (await mocks.vercelHooks()).length;
  const publishedBefore = await setting('published_at');
  const mark = await auditMark();

  await mocks.failVercel('status', 1, 500);
  await publishButton(page).click();
  await expect(page).toHaveURL(/\/admin\/inventario\?publicado=0&estado=500$/);
  await expect(page.locator('main > .alert-bad')).toHaveText(PUBLISH_FAILED);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inventario');
  // Nada quedó como publicado: el aviso de cambios sin publicar sigue ahí.
  await expect(publishButton(page)).toBeVisible();
  expect(await setting('published_at')).toBe(publishedBefore);
  expect((await mocks.vercelHooks()).length).toBe(hooks);
  expect(await auditSince(mark, 'site.publish')).toHaveLength(0);
  expect(await auditSince(mark, 'site.publish_failed')).toMatchObject([{ user_id: (await ownerRow()).id, after: { message: PUBLISH_FAILED, status: 500, reason: null } }]);

  // En Actividad se lee qué pasó.
  await page.goto('/admin/actividad');
  const row = page.locator('section.card tbody tr').first();
  await expect(row).toContainText('Intentó publicar y falló');
  await expect(row).toContainText(PUBLISH_FAILED);

  // El segundo intento sale bien.
  await page.goto('/admin/inventario');
  await publishButton(page).click();
  await expect(page).toHaveURL(/\/admin\/inventario\?publicado=1$/);
  await expect(page.locator('main > .alert-ok')).toHaveText(PUBLISHING);
  await expect(publishButton(page)).toHaveCount(0);
  expect((await mocks.vercelHooks()).length).toBe(hooks + 1);
});

test('si la web corta la conexión o se queda sin contestar, publicar no rompe el panel ni lo deja esperando', async ({ page }) => {
  await setSetting('published_at', new Date(Date.now() - 60_000).toISOString());
  await touchCatalog();
  const publishedBefore = await setting('published_at');
  const mark = await auditMark();

  // Conexión cortada.
  await page.goto('/admin/productos');
  await mocks.failVercel('drop', 1);
  await publishButton(page).click();
  await expect(page).toHaveURL(/\/admin\/productos\?publicado=0&motivo=red$/);
  await expect(page.locator('main > .alert-bad')).toHaveText(PUBLISH_FAILED);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Productos');
  await expect(publishButton(page)).toBeVisible();

  // Sin respuesta: a los 10 segundos se da por fallido.
  await mocks.failVercel('hang', 1);
  const started = Date.now();
  await publishButton(page).click();
  await expect(page).toHaveURL(/\/admin\/productos\?publicado=0&motivo=red$/, { timeout: 25_000 });
  expect(Date.now() - started).toBeLessThan(20_000);
  await expect(page.locator('main > .alert-bad')).toHaveText(PUBLISH_FAILED);
  await expect(publishButton(page)).toBeVisible();

  expect(await setting('published_at')).toBe(publishedBefore);
  const failures = await auditSince(mark, 'site.publish_failed');
  expect(failures).toHaveLength(2);
  for (const f of failures) expect(f.after).toMatchObject({ message: PUBLISH_FAILED, status: null, reason: 'network' });
  // La dirección secreta con la que se publica no queda en el registro.
  expect(JSON.stringify(failures)).not.toContain('/vercel/hook');
});

// CORREGIDO el 15 dic 2026; así fallaba antes (seguridad, bajo): el aviso verde/rojo de arriba del panel muestra cualquier texto que llegue en
// la dirección (?publicado=1&msg=...). Va escapado (no ejecuta código), pero con un enlace cualquiera puede
// hacer que el panel le muestre a la dueña un mensaje falso con apariencia oficial.
//   backend/src/layouts/AdminLayout.astro (lee `msg` de la URL y lo pinta) y backend/src/pages/admin/publicar.ts (manda el texto por la URL).
test('el aviso superior del panel no muestra texto que alguien ponga en la dirección', async ({ page }) => {
  const fake = 'Tu cuenta fue suspendida. Llama al 300 000 0000 para reactivarla.';
  await page.goto(`/admin/pedidos?publicado=1&msg=${encodeURIComponent(fake)}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pedidos');
  expect(await page.getByText(fake).count()).toBe(0);
});
