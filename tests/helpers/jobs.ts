// Dispara una vuelta de las tareas periódicas del backend (vencer reservas, conciliar pagos,
// reintentar correos y avisos) con el script real backend/scripts/run-jobs.ts.
import { resolve } from 'node:path';
import { BACKEND_DIR, backendEnv } from '../setup/env';
import { runNode } from '../setup/proc';

export function runJobs(): Promise<string> {
  return runNode([resolve(BACKEND_DIR, 'node_modules/tsx/dist/cli.mjs'), 'scripts/run-jobs.ts'], { cwd: BACKEND_DIR, env: backendEnv, label: 'run-jobs', timeoutMs: 60_000 });
}
