// Procesos hijo: comandos que terminan (migrar, sembrar, compilar) y servidores que quedan vivos.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const baseEnv = () => ({ ...process.env });

// Corre `node <args>` y espera a que termine. Si falla, muestra el final de la salida.
export function runNode(args: string[], opts: { cwd: string; env?: Record<string, string>; label: string; timeoutMs?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd, env: { ...baseEnv(), ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${opts.label}: se pasó de ${opts.timeoutMs ?? 300_000} ms\n${out.slice(-2000)}`));
    }, opts.timeoutMs ?? 300_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${opts.label}: terminó con código ${code}\n${out.slice(-3000)}`));
    });
  });
}

// Arranca `node <args>` y lo deja vivo, con la salida en un archivo de log.
export function startNode(args: string[], opts: { cwd: string; env?: Record<string, string>; logFile: string }): ChildProcess {
  mkdirSync(dirname(opts.logFile), { recursive: true });
  const log = createWriteStream(opts.logFile, { flags: 'a' });
  const child = spawn(process.execPath, args, { cwd: opts.cwd, env: { ...baseEnv(), ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return child;
}

export async function isUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function waitFor(url: string, label: string, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isUp(url)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`${label} no respondió en ${url} tras ${timeoutMs} ms`);
}
