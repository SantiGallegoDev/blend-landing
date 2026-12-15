// Limpieza de puertos: si un arranque anterior se cerró a la fuerza (pasa en Windows), sus
// procesos quedan vivos ocupando los puertos. Aquí se buscan y se cierran.
import { execFileSync } from 'node:child_process';
import { PORTS } from './env';
import { isUp } from './proc';

export function pidsOnPort(port: number): number[] {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' });
      // Columnas: Proto, Dirección local, Dirección remota, Estado, PID.
      const pids = out
        .split('\n')
        .map((l) => l.trim().split(/\s+/))
        .filter((c) => c[3] === 'LISTENING' && c[1]?.endsWith(`:${port}`))
        .map((c) => Number(c[4]));
      return [...new Set(pids)].filter((p) => p > 0 && p !== process.pid);
    }
    return execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).split('\n').map(Number).filter(Boolean);
  } catch {
    return [];
  }
}

export function freePort(port: number): number {
  const pids = pidsOnPort(port);
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/F', '/T'], { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
  return pids.length;
}

// Cierra lo que haya en los puertos de este entorno (backend, web, simuladores y Postgres).
export async function freeEnvironmentPorts(): Promise<number> {
  let killed = 0;
  for (const port of Object.values(PORTS)) killed += freePort(port);
  if (killed) await new Promise((r) => setTimeout(r, 1500));
  return killed;
}

export async function environmentIsUp(origins: { api: string; web: string; mocks: string }) {
  const [api, web, mocks] = await Promise.all([isUp(`${origins.api}/healthz`), isUp(`${origins.web}/`), isUp(`${origins.mocks}/_health`)]);
  return api && web && mocks;
}
