// Acceso directo a la base de pruebas, para preparar casos y comprobar lo que dejó el sistema.
import postgres from 'postgres';
import { DATABASE_URL } from '../setup/env';

export const sql = postgres(DATABASE_URL, { max: 3, idle_timeout: 5, onnotice: () => {} });

export type OrderRow = {
  id: string; number: number; status: string; fulfillment: string; mp_order_id: string | null; mp_status: string | null; mp_status_detail: string | null;
  subtotal: number; delivery_fee: number; total: number; customer_name: string; email: string; phone: string; city: string | null; address: string | null;
  delivery_notes: string | null; has_physical: boolean; has_digital: boolean; stock_lines: { variantId: string; qty: number }[]; stock_state: string;
  reserved_until: Date | null; consent_at: Date; consent_ip: string | null; paid_at: Date | null; created_at: Date; updated_at: Date; public_token_hash: string;
};

export const db = {
  async order(id: string): Promise<OrderRow> {
    const [row] = await sql<OrderRow[]>`select * from "order" where id = ${id}`;
    if (!row) throw new Error(`No existe el pedido ${id}`);
    return row;
  },
  orderByNumber: async (number: number) => (await sql<OrderRow[]>`select * from "order" where number = ${number}`)[0],
  ordersByEmail: (email: string) => sql<OrderRow[]>`select * from "order" where email = ${email} order by created_at`,
  items: (orderId: string) => sql`select * from order_item where order_id = ${orderId} order by name`,
  events: (orderId: string) => sql<{ type: string; message: string; user_id: string | null }[]>`select type, message, user_id from order_event where order_id = ${orderId} order by id`,
  emails: (orderId: string) => sql<{ id: number; kind: string; to: string; subject: string; body: string; html: string | null; status: string; attempts: number; error: string | null }[]>`
    select * from email_log where order_id = ${orderId} order by id`,
  emailsTo: (to: string) => sql<{ id: number; kind: string; to: string; subject: string; body: string; status: string }[]>`select * from email_log where "to" = ${to} order by id`,
  grants: (orderId: string) => sql<{ id: string; downloads: number; max_downloads: number; expires_at: Date; revoked_at: Date | null; token_hash: string }[]>`
    select * from download_grant where order_id = ${orderId} order by created_at`,
  webhookEvents: (dataId: string) => sql<{ id: string; topic: string; signature_valid: boolean | null; processed_at: Date | null; error: string | null }[]>`
    select * from webhook_event where data_id = ${dataId} order by received_at`,
  telegramMessages: (orderId: string) => sql<{ id: number; status: string; text: string; attempts: number; error: string | null }[]>`select * from telegram_message where order_id = ${orderId} order by id`,
  movements: (variantId: string, orderId?: string) =>
    orderId
      ? sql<{ delta: number; stock_after: number; reason: string; note: string | null }[]>`select delta, stock_after, reason, note from inventory_movement where variant_id = ${variantId} and order_id = ${orderId} order by id`
      : sql<{ delta: number; stock_after: number; reason: string; note: string | null }[]>`select delta, stock_after, reason, note from inventory_movement where variant_id = ${variantId} order by id`,
  async stock(variantId: string): Promise<number> {
    const [row] = await sql<{ stock: number }[]>`select stock from variant where id = ${variantId}`;
    return row.stock;
  },
  setStock: (variantId: string, stock: number) => sql`update variant set stock = ${stock} where id = ${variantId}`,
  async delivery(): Promise<{ fee: number | null; cities: string[]; note: string }> {
    const [row] = await sql<{ value: any }[]>`select value from setting where key = 'delivery'`;
    return row?.value;
  },
  setDelivery: (value: { fee: number | null; cities: string[]; note: string }) =>
    sql`insert into setting (key, value) values ('delivery', ${sql.json(value as any)}) on conflict (key) do update set value = excluded.value`,
  // Borra los contadores de límite de peticiones (checkout, consultas, inicio de sesión).
  clearRateLimits: () => sql`delete from rate_limit`,
  clearLoginGuard: (email?: string) => (email ? sql`delete from login_guard where email = ${email}` : sql`delete from login_guard`),
  // Deja la reserva de un pedido vencida, como si hubiera pasado la hora.
  expireReservation: (orderId: string) => sql`update "order" set reserved_until = now() - interval '5 minutes' where id = ${orderId}`,
  // Envejece el pedido para que la conciliación lo revise (mira los que llevan 10 min sin cambios).
  ageOrder: (orderId: string, minutes = 15) => sql`update "order" set updated_at = now() - make_interval(mins => ${minutes}) where id = ${orderId}`,
  audit: (action: string) => sql<{ action: string; entity: string | null; entity_id: string | null; user_id: string | null; before: any; after: any }[]>`
    select action, entity, entity_id, user_id, before, after from audit_log where action = ${action} order by id`,
  userByEmail: async (email: string) => (await sql<{ id: string; email: string; role: string; disabled: boolean; two_factor_enabled: boolean | null }[]>`select * from "user" where email = ${email}`)[0],
};
