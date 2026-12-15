// Correos que el backend "envió": sin RESEND_API_KEY los imprime en su log, y de ahí se leen
// (es la única forma de ver enlaces de descarga o de invitación, que no quedan en la base).
import { existsSync, readFileSync } from 'node:fs';
import { BACKEND_LOG } from '../setup/env';

export type PrintedEmail = { to: string; subject: string; text: string };

export const backendLog = () => (existsSync(BACKEND_LOG) ? readFileSync(BACKEND_LOG, 'utf8') : '');

export function printedEmails(): PrintedEmail[] {
  const out: PrintedEmail[] = [];
  const re = /── correo \(sin enviar\) ──\r?\npara: (.*)\r?\nasunto: (.*)\r?\n\r?\n([\s\S]*?)\r?\n────────────────────────/g;
  for (const m of backendLog().matchAll(re)) out.push({ to: m[1].trim(), subject: m[2].trim(), text: m[3] });
  return out;
}

// Espera el último correo que cumpla el filtro (el log se escribe con un pequeño retraso).
export async function waitForEmail(filter: { to?: string; subject?: RegExp | string; after?: number }, timeoutMs = 10_000): Promise<PrintedEmail> {
  const matches = (e: PrintedEmail) =>
    (!filter.to || e.to === filter.to) && (!filter.subject || (typeof filter.subject === 'string' ? e.subject.includes(filter.subject) : filter.subject.test(e.subject)));
  const start = Date.now();
  for (;;) {
    const found = printedEmails().slice(filter.after ?? 0).filter(matches);
    if (found.length) return found[found.length - 1];
    if (Date.now() - start > timeoutMs) throw new Error(`No llegó ningún correo con ${JSON.stringify({ ...filter, subject: String(filter.subject) })}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export const linksIn = (text: string): string[] => text.match(/https?:\/\/[^\s<>"')]+/g) ?? [];
