// Cliente de las rutas /_control de los simuladores (tests/mocks/server.ts).
import { MOCKS_ORIGIN } from '../setup/env';
import type { MpOrder } from '../mocks/server';

async function control<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${MOCKS_ORIGIN}/_control${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Simulador ${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

type State = {
  mpOrders: MpOrder[];
  calls: { api: 'mp' | 'tg' | 'vercel'; method: string; path: string; idempotencyKey?: string | null; authorized?: boolean; at: string }[];
  webhooks: { orderId: string; valid: boolean; requestId: string; responseStatus: number }[];
  tgMessages: { chat_id: string; text: string; at: string }[];
  tgWebhook: { url: string; secret_token: string };
  vercelHooks: string[];
};

// Resultado del pago en el simulador → estado de la orden en Mercado Pago.
export const OUTCOME = {
  approved: { status: 'processed', status_detail: 'accredited' },
  rejected: { status: 'failed', status_detail: 'cc_rejected_other_reason' },
  pending: { status: 'action_required', status_detail: 'waiting_transfer' },
  processing: { status: 'processing', status_detail: 'in_review' },
  expired: { status: 'expired', status_detail: 'expired' },
} as const;

export const mocks = {
  state: () => control<State>('/state'),
  reset: () => control('/reset', {}),
  async mpOrder(id: string): Promise<MpOrder> {
    const o = (await mocks.state()).mpOrders.find((x) => x.id === id);
    if (!o) throw new Error(`El simulador no tiene la orden ${id}`);
    return o;
  },
  async mpOrderByReference(orderId: string): Promise<MpOrder | undefined> {
    return (await mocks.state()).mpOrders.find((x) => x.external_reference === orderId);
  },
  setMpOrder: (id: string, patch: Partial<Pick<MpOrder, 'status' | 'status_detail' | 'total_amount' | 'total_paid_amount' | 'currency' | 'external_reference'>>) =>
    control<MpOrder>(`/mp/orders/${id}`, patch),
  // Manda al backend el aviso de Mercado Pago para esa orden (firma válida salvo que se pida lo contrario).
  webhook: (id: string, opts: { valid?: boolean; requestId?: string } = {}) => control<{ status: number; requestId: string }>(`/mp/orders/${id}/webhook`, opts),
  // Cambia el estado de la orden en el simulador y avisa al backend, como hace Mercado Pago al pagar.
  async settle(id: string, outcome: keyof typeof OUTCOME = 'approved') {
    await mocks.setMpOrder(id, OUTCOME[outcome]);
    return mocks.webhook(id);
  },
  // Las próximas `times` llamadas a la API de Mercado Pago responden con ese error.
  failMp: (status: number, times: number) => control('/mp/fail', { status, times }),
  createForeignOrder: (data: { id?: string; external_reference?: string; status?: string; total_amount?: string | number }) => control<{ id: string }>('/mp/orders', data),
  tgMessages: async () => (await mocks.state()).tgMessages,
  failTelegram: (chatId: string, code: number | null) => control('/tg/fail', { chat_id: chatId, code }),
  vercelHooks: async () => (await mocks.state()).vercelHooks,
  // Las próximas `times` publicaciones fallan: 'status' responde ese código, 'drop' corta la conexión y
  // 'hang' no responde nunca. Con times = 0 se quita la falla.
  failVercel: (mode: 'status' | 'drop' | 'hang', times: number, status = 500) => control('/vercel/fail', { mode, status, times }),
};
