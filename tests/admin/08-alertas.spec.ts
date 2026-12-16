// Alertas por Telegram: estado del bot, vincular chats con un código (simulando lo que Telegram le manda
// al webhook), mensaje de prueba, pausar, quitar y el aviso de cada compra pagada.
import { createHash } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_ORIGIN, API_ORIGIN, MOCKS_ORIGIN, OWNER, TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME } from '../setup/env';
import {
  actionError, auditMark, auditSince, callAction, ensureOwnerState, formatCOP, ownerApi, ownerRow, randomIp, restoreStock, stockSnapshot, type StockSnapshot,
} from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { mocks } from '../helpers/mocks';
import { customer, delivery, lata, paidOrder, seed, settle, startOrder } from '../helpers/shop';

const WEBHOOK = `${API_ORIGIN}/api/webhooks/telegram`;
const SECRET = createHash('sha256').update(`blend-telegram-webhook:${TELEGRAM_BOT_TOKEN}`).digest('hex');

let stock: StockSnapshot;
let startedAt: Date;
let n = 0;
const chatIds: string[] = [];
// Id de chat de Telegram que nadie más usa (los grupos tienen id negativo).
const newChatId = (group = true) => {
  const id = `${group ? '-' : ''}${Date.now()}${++n}`;
  chatIds.push(id);
  return id;
};

test.beforeAll(async () => {
  await ensureOwnerState();
  stock = await stockSnapshot();
  [{ now: startedAt }] = await sql<{ now: Date }[]>`select now()`;
});
test.beforeEach(async () => {
  await db.clearRateLimits();
});
// Los chats y códigos de cada prueba se borran, y el simulador deja de fallar para ellos.
test.afterEach(async () => {
  for (const id of chatIds.splice(0)) {
    await mocks.failTelegram(id, null);
    await sql`delete from telegram_chat where chat_id = ${id}`;
  }
  await sql`delete from telegram_link where created_at >= ${startedAt}`;
});
test.afterAll(async () => {
  await restoreStock(stock);
});

type TgChat = { id: number | string; type: 'private' | 'group' | 'supergroup' | 'channel'; title?: string; first_name?: string; last_name?: string; username?: string };
let updateId = 1000;
// Lo que Telegram le manda al backend cuando pasa algo en un chat.
async function telegramSends(request: APIRequestContext, update: Record<string, unknown>, opts: { secret?: string | null } = {}) {
  const headers: Record<string, string> = { 'x-forwarded-for': randomIp() };
  if (opts.secret !== null) headers['x-telegram-bot-api-secret-token'] = opts.secret ?? SECRET;
  return (await request.post(WEBHOOK, { headers, data: { update_id: ++updateId, ...update } })).status();
}
const says = (request: APIRequestContext, chat: TgChat, text: string, opts: { secret?: string | null } = {}) =>
  telegramSends(request, { [chat.type === 'channel' ? 'channel_post' : 'message']: { chat: { ...chat, id: Number(chat.id) }, text } }, opts);
const repliesTo = async (chatId: string) => (await mocks.tgMessages()).filter((m) => m.chat_id === chatId).map((m) => m.text);
const chatInDb = async (chatId: string) => (await sql<any[]>`select * from telegram_chat where chat_id = ${chatId}`)[0];

// Código nuevo, pedido con la acción real del panel (la respuesta viene en el formato de Astro: una tabla de valores).
async function newCode(): Promise<string> {
  const api = await ownerApi();
  const res = await callAction(api, 'alerts.linkCode', {});
  expect(await actionError(res)).toBeNull();
  const table = JSON.parse(await res.text()) as [Record<string, number>, ...unknown[]];
  await api.dispose();
  return table[table[0].code] as string;
}
// Chat ya vinculado, por el camino real: código del panel + /start desde el chat.
async function linkedChat(request: APIRequestContext, title: string, type: TgChat['type'] = 'group'): Promise<{ id: string; chatId: string; title: string }> {
  const chatId = newChatId(type !== 'private');
  expect(await says(request, { id: chatId, type, title }, `/start ${await newCode()}`)).toBe(200);
  const row = await chatInDb(chatId);
  expect(row, `el chat ${title} quedó vinculado`).toBeTruthy();
  return { id: row.id, chatId, title };
}

const card = (page: Page, title: string) => page.locator('section.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const chatRow = (page: Page, title: string) => card(page, 'Chats que reciben alertas').locator('tbody tr').filter({ hasText: title });

test('muestra el bot conectado; si el webhook apunta a otra parte lo avisa y "Reconectar" lo vuelve a registrar', async ({ page, request }) => {
  const api = await ownerApi();
  expect(await actionError(await callAction(api, 'alerts.reconnect', {}))).toBeNull();
  await api.dispose();
  await page.goto('/admin/alertas');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Alertas por Telegram');
  await expect(card(page, 'Bot')).toContainText('Blend Pruebas');
  await expect(card(page, 'Bot').getByRole('link', { name: `@${TELEGRAM_BOT_USERNAME}` })).toHaveAttribute('href', `https://t.me/${TELEGRAM_BOT_USERNAME}`);
  await expect(card(page, 'Bot').locator('.badge')).toHaveText('Conectado');
  // Ni el token del bot ni el secreto del webhook salen en la página.
  const html = await page.content();
  expect(html).not.toContain(TELEGRAM_BOT_TOKEN);
  expect(html).not.toContain(SECRET);

  // Alguien registró el webhook del bot en otro servidor (se le dice directamente al simulador de Telegram).
  await request.post(`${MOCKS_ORIGIN}/tg/bot${TELEGRAM_BOT_TOKEN}/setWebhook`, { data: { url: 'https://otro-servidor.test/hook' } });
  await page.reload();
  await expect(card(page, 'Bot').locator('.badge')).toHaveText('Sin conexión');
  await expect(card(page, 'Bot')).toContainText('El bot no está conectado con el panel. Toca “Reconectar”.');
  await card(page, 'Bot').getByRole('button', { name: 'Reconectar' }).click();
  await expect(page.locator('.alert-ok')).toHaveText('Bot reconectado: ya vuelve a recibir mensajes.');
  await expect(card(page, 'Bot').locator('.badge')).toHaveText('Conectado');
  expect((await mocks.state()).tgWebhook).toEqual({ url: WEBHOOK, secret_token: SECRET });
});

test('generar un código y mandárselo al bot desde un grupo vincula ese chat; el código sirve una sola vez', async ({ page, request }) => {
  const mark = await auditMark();
  await page.goto('/admin/alertas');
  await page.getByRole('button', { name: 'Generar código' }).click();
  const box = page.getByLabel('Código', { exact: true });
  await expect(box).toHaveText(/^[A-HJ-NP-Z2-9]{10}$/);
  const code = (await box.textContent())!.trim();
  await expect(page.getByRole('link', { name: 'Agregar a un grupo' })).toHaveAttribute('href', `https://t.me/${TELEGRAM_BOT_USERNAME}?startgroup=${code}`);
  await expect(page.getByRole('link', { name: 'Recibirlas yo, en privado' })).toHaveAttribute('href', `https://t.me/${TELEGRAM_BOT_USERNAME}?start=${code}`);
  expect(await auditSince(mark, 'telegram.link_code')).toMatchObject([{ user_id: (await ownerRow()).id }]);
  // En la base queda la huella del código, no el código.
  const [link] = await sql<any[]>`select * from telegram_link order by created_at desc limit 1`;
  expect(link.code_hash).toBe(createHash('sha256').update(code).digest('hex'));
  expect(link.used_at).toBeNull();
  expect(Math.round((link.expires_at.getTime() - link.created_at.getTime()) / 60_000)).toBe(15);

  // El bot entra al grupo con el enlace: Telegram le manda "/start@bot CODIGO" al webhook.
  const group = newChatId();
  expect(await says(request, { id: group, type: 'group', title: 'Equipo Blend (prueba)' }, `/start@${TELEGRAM_BOT_USERNAME} ${code}`)).toBe(200);
  expect(await repliesTo(group)).toEqual(['✅ Listo. Este chat va a recibir un aviso por cada compra nueva en Blend.']);
  expect(await chatInDb(group)).toMatchObject({ title: 'Equipo Blend (prueba)', type: 'group', enabled: true, added_by: (await ownerRow()).id, last_error: null });

  await page.getByRole('link', { name: 'actualiza esta página' }).click();
  await expect(chatRow(page, 'Equipo Blend (prueba)')).toContainText('Grupo · agregado');
  await expect(chatRow(page, 'Equipo Blend (prueba)').locator('.badge')).toHaveText('Activo');
  await expect(page.getByRole('button', { name: 'Generar código' })).toBeVisible();

  // El mismo código ya no vincula otro chat.
  const other = newChatId();
  expect(await says(request, { id: other, type: 'group', title: 'Grupo ajeno' }, `/start ${code}`)).toBe(200);
  expect(await repliesTo(other)).toEqual(['Ese código no sirve o ya venció. Genera uno nuevo en el panel de Blend → Alertas.']);
  expect(await chatInDb(other)).toBeUndefined();
});

test('el código también se puede pegar en privado o publicar en un canal; vencido, inventado o para otro bot no vincula', async ({ request }) => {
  // En privado basta con pegar el código, incluso en minúsculas.
  const person = newChatId(false);
  expect(await says(request, { id: person, type: 'private', first_name: 'Marta', last_name: 'Mamá' }, (await newCode()).toLowerCase())).toBe(200);
  expect(await chatInDb(person)).toMatchObject({ title: 'Marta Mamá', type: 'private', enabled: true });
  // En un canal se publica /vincular CODIGO.
  const channel = newChatId();
  expect(await says(request, { id: channel, type: 'channel', title: 'Canal de ventas' }, `/vincular ${await newCode()}`)).toBe(200);
  expect(await chatInDb(channel)).toMatchObject({ title: 'Canal de ventas', type: 'channel' });

  // Código vencido (pasaron los 15 minutos).
  const late = newChatId();
  const expired = await newCode();
  await sql`update telegram_link set expires_at = now() - interval '1 minute' where code_hash = ${createHash('sha256').update(expired).digest('hex')}`;
  expect(await says(request, { id: late, type: 'group', title: 'Llegó tarde' }, `/start ${expired}`)).toBe(200);
  expect(await repliesTo(late)).toEqual(['Ese código no sirve o ya venció. Genera uno nuevo en el panel de Blend → Alertas.']);
  expect(await chatInDb(late)).toBeUndefined();

  // Código inventado.
  const guess = newChatId();
  expect(await says(request, { id: guess, type: 'group', title: 'Adivinando' }, '/start ABCDEFGHJK')).toBe(200);
  expect(await chatInDb(guess)).toBeUndefined();

  // Un comando dirigido a otro bot, o una conversación normal del grupo, se ignoran sin responder ni gastar el código.
  const quiet = newChatId();
  const unused = await newCode();
  expect(await says(request, { id: quiet, type: 'group', title: 'Grupo cualquiera' }, `/start@otro_bot ${unused}`)).toBe(200);
  expect(await says(request, { id: quiet, type: 'group', title: 'Grupo cualquiera' }, `hola a todos, el código es ${unused}`)).toBe(200);
  expect(await repliesTo(quiet)).toEqual([]);
  expect(await chatInDb(quiet)).toBeUndefined();
  expect(await says(request, { id: quiet, type: 'group', title: 'Grupo cualquiera' }, `/start ${unused}`)).toBe(200);
  expect(await chatInDb(quiet)).toMatchObject({ title: 'Grupo cualquiera' });

  // En privado, sin código, el bot explica qué hacer.
  const curious = newChatId(false);
  expect(await says(request, { id: curious, type: 'private', first_name: 'Curioso' }, '/start')).toBe(200);
  expect((await repliesTo(curious))[0]).toContain('genera un código en el panel → Alertas');
  expect(await chatInDb(curious)).toBeUndefined();
});

test('el webhook de Telegram solo atiende avisos que traen el secreto registrado', async ({ request }) => {
  const code = await newCode();
  const chat = newChatId();
  const group: TgChat = { id: chat, type: 'group', title: 'Grupo del intruso' };
  expect(await says(request, group, `/start ${code}`, { secret: null })).toBe(401);
  expect(await says(request, group, `/start ${code}`, { secret: '' })).toBe(401);
  expect(await says(request, group, `/start ${code}`, { secret: 'a'.repeat(SECRET.length) })).toBe(401);
  expect(await says(request, group, `/start ${code}`, { secret: SECRET.slice(0, -1) })).toBe(401);
  // El token del bot no sirve como secreto.
  expect(await says(request, group, `/start ${code}`, { secret: TELEGRAM_BOT_TOKEN })).toBe(401);
  expect(await chatInDb(chat)).toBeUndefined();
  expect(await repliesTo(chat)).toEqual([]);
  const [link] = await sql<any[]>`select used_at from telegram_link where code_hash = ${createHash('sha256').update(code).digest('hex')}`;
  expect(link.used_at).toBeNull();

  // Con el secreto, un cuerpo que no es JSON se rechaza y uno válido sí vincula.
  const garbage = await request.post(WEBHOOK, { headers: { 'x-telegram-bot-api-secret-token': SECRET, 'content-type': 'application/json', 'x-forwarded-for': randomIp() }, data: Buffer.from('{no es json') });
  expect(garbage.status()).toBe(400);
  expect((await request.get(WEBHOOK)).status()).toBe(404);
  expect(await says(request, group, `/start ${code}`)).toBe(200);
  expect(await chatInDb(chat)).toMatchObject({ title: 'Grupo del intruso', enabled: true });
});

test('"Probar" manda un mensaje al chat; si Telegram lo rechaza se ve el motivo y, si sacaron al bot, el chat queda pausado', async ({ page, request }) => {
  const chat = await linkedChat(request, 'Pedidos Blend (prueba)');
  const mark = await auditMark();
  await page.goto('/admin/alertas');
  await expect(chatRow(page, chat.title).locator('td').nth(2)).toHaveText('—');
  await chatRow(page, chat.title).getByRole('button', { name: 'Probar' }).click();
  await expect(page.locator('.alert-ok')).toHaveText(`Mensaje de prueba enviado a ${chat.title}.`);
  expect((await repliesTo(chat.chatId)).at(-1)).toBe(`🔔 Prueba de alertas de <b>Blend</b>, enviada por ${OWNER.name}. Aquí van a llegar las compras nuevas y los pedidos que necesiten revisión.`);
  await expect(chatRow(page, chat.title).locator('td').nth(2)).not.toHaveText('—');
  expect(await auditSince(mark, 'telegram.test')).toMatchObject([{ entity_id: chat.id, user_id: (await ownerRow()).id }]);

  await mocks.failTelegram(chat.chatId, 400);
  await chatRow(page, chat.title).getByRole('button', { name: 'Probar' }).click();
  await expect(page.locator('.alert-bad')).toHaveText('Telegram no aceptó el mensaje. Detalle técnico: Bad Request: simulated');
  await expect(chatRow(page, chat.title)).toContainText('Bad Request: simulated');
  await expect(chatRow(page, chat.title).locator('.badge')).toHaveText('Activo');

  // 403: al bot lo sacaron del grupo. No tiene sentido seguir intentando: queda pausado.
  await mocks.failTelegram(chat.chatId, 403);
  await chatRow(page, chat.title).getByRole('button', { name: 'Probar' }).click();
  await expect(page.locator('.alert-bad')).toContainText('Forbidden: bot was kicked from the group chat');
  await expect(chatRow(page, chat.title).locator('.badge')).toHaveText('Pausado');
  await expect(chatRow(page, chat.title).getByRole('button', { name: 'Probar' })).toHaveCount(0);
  expect(await auditSince(mark, 'telegram.test')).toHaveLength(1);
});

test('cada compra pagada avisa a los chats activos, sin datos de contacto del cliente; un chat pausado no recibe hasta activarlo', async ({ page, request }) => {
  const [team, boss] = [await linkedChat(request, 'Equipo de despacho (prueba)'), await linkedChat(request, 'Jefa (prueba)', 'private')];
  const mark = await auditMark();
  await page.goto('/admin/alertas');
  await chatRow(page, boss.title).getByRole('button', { name: 'Pausar' }).click();
  await expect(chatRow(page, boss.title).locator('.badge')).toHaveText('Pausado');
  await expect(chatRow(page, boss.title).getByRole('button', { name: 'Activar' })).toBeVisible();
  await expect(chatRow(page, boss.title).getByRole('button', { name: 'Probar' })).toHaveCount(0);
  expect(await auditSince(mark, 'telegram.chat_disable')).toMatchObject([{ entity_id: boss.id, after: { title: boss.title } }]);

  // Un pedido sin pagar o rechazado no avisa.
  const who = customer('alerta');
  const unpaid = await startOrder(request, { items: [{ variantId: lata('detox').id, qty: 1 }], customer: customer('alerta-sin-pagar') });
  await settle(unpaid, 'rejected');
  expect((await repliesTo(team.chatId)).filter((t) => t.includes(unpaid.number))).toEqual([]);

  const order = await paidOrder(request, { items: [{ variantId: lata('detox').id, qty: 2 }, { variantId: seed().ebook.variantId, qty: 1 }], customer: who, delivery: delivery('Calarcá') });
  const row = await db.order(order.id);
  const [alert] = (await repliesTo(team.chatId)).filter((t) => t.includes(order.number));
  expect(alert).toContain(`🛒 <b>Nueva compra ${order.number}</b> · ${formatCOP(row.total)}`);
  expect(alert).toContain(`${who.name} · Calarcá`);
  expect(alert).toContain(`· 2 × Detox (Lata 330 ml) — ${formatCOP(20000)}`);
  expect(alert).toContain(`· 1 × ${seed().ebook.name}`);
  expect(alert).toContain(`· Domicilio — ${formatCOP(row.delivery_fee)}`);
  expect(alert).toContain(`<a href="${ADMIN_ORIGIN}/admin/pedidos/${order.id}">Ver el pedido en el panel</a>`);
  // Teléfono, correo y dirección no quedan en el historial del chat.
  for (const secret of [who.email, who.phone, row.address!]) expect(alert).not.toContain(secret);
  expect((await repliesTo(boss.chatId)).filter((t) => t.includes(order.number))).toEqual([]);
  expect(await db.telegramMessages(order.id)).toMatchObject([{ status: 'sent', attempts: 1, error: null }]);

  // El panel lo muestra entre los últimos avisos, con enlace al pedido.
  await page.reload();
  const last = card(page, 'Últimos avisos').locator('tbody tr').first();
  await expect(last).toContainText(team.title);
  await expect(last.locator('.badge')).toHaveText('Enviado');
  await expect(last.getByRole('link', { name: 'Ver pedido' })).toHaveAttribute('href', `/admin/pedidos/${order.id}`);

  // Al activarlo de nuevo, la siguiente compra le llega a los dos.
  await chatRow(page, boss.title).getByRole('button', { name: 'Activar' }).click();
  await expect(chatRow(page, boss.title).locator('.badge')).toHaveText('Activo');
  expect(await auditSince(mark, 'telegram.chat_enable')).toMatchObject([{ entity_id: boss.id }]);
  const second = await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }], customer: customer('alerta-digital') });
  for (const chat of [team, boss]) {
    const [text] = (await repliesTo(chat.chatId)).filter((t) => t.includes(second.number));
    expect(text, chat.title).toContain('· Solo digital');
    expect(text).not.toContain('Domicilio');
  }
});

test('quitar un chat pide confirmación y deja de recibir avisos; si sacan al bot del grupo el chat queda pausado solo', async ({ page, request }) => {
  const [gone, kicked] = [await linkedChat(request, 'Grupo que se va (prueba)'), await linkedChat(request, 'Grupo que echa al bot (prueba)')];
  const mark = await auditMark();
  await page.goto('/admin/alertas');

  // Cancelar la confirmación no quita nada.
  page.once('dialog', async (d) => {
    expect(d.message()).toBe(`¿Quitar ${gone.title}? Dejará de recibir alertas.`);
    await d.dismiss();
  });
  await chatRow(page, gone.title).getByRole('button', { name: 'Quitar' }).click();
  await expect(chatRow(page, gone.title)).toHaveCount(1);
  expect(await chatInDb(gone.chatId)).toBeTruthy();

  page.once('dialog', (d) => void d.accept());
  await chatRow(page, gone.title).getByRole('button', { name: 'Quitar' }).click();
  await expect(page.locator('.alert-ok')).toHaveText(`${gone.title} ya no recibe alertas.`);
  await expect(chatRow(page, gone.title)).toHaveCount(0);
  expect(await chatInDb(gone.chatId)).toBeUndefined();
  expect(await auditSince(mark, 'telegram.chat_remove')).toMatchObject([{ entity_id: gone.id, before: { title: gone.title, type: 'group' } }]);

  // Telegram avisa que sacaron al bot del otro grupo.
  expect(await telegramSends(request, { my_chat_member: { chat: { id: Number(kicked.chatId), type: 'group', title: kicked.title }, new_chat_member: { status: 'kicked' } } })).toBe(200);
  await page.goto('/admin/alertas');
  await expect(chatRow(page, kicked.title).locator('.badge')).toHaveText('Pausado');
  await expect(chatRow(page, kicked.title)).toContainText('El bot ya no está en este chat.');

  // Ninguno de los dos recibe la siguiente compra.
  const order = await paidOrder(request, { items: [{ variantId: seed().ebook.variantId, qty: 1 }], customer: customer('alerta-nadie') });
  for (const chat of [gone, kicked]) expect((await repliesTo(chat.chatId)).filter((t) => t.includes(order.number))).toEqual([]);

  // El grupo cambia de nombre o se convierte en supergrupo: el panel sigue al chat.
  expect(await telegramSends(request, { message: { chat: { id: Number(kicked.chatId), type: 'group', title: 'x' }, new_chat_title: 'Grupo renombrado (prueba)' } })).toBe(200);
  expect((await chatInDb(kicked.chatId)).title).toBe('Grupo renombrado (prueba)');
  const migrated = newChatId();
  expect(await telegramSends(request, { message: { chat: { id: Number(kicked.chatId), type: 'group', title: 'x' }, migrate_to_chat_id: Number(migrated) } })).toBe(200);
  expect(await chatInDb(kicked.chatId)).toBeUndefined();
  expect(await chatInDb(migrated)).toMatchObject({ id: kicked.id, type: 'supergroup', title: 'Grupo renombrado (prueba)' });
});
