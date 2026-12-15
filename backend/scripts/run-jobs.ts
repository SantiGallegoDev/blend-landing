// Corre una sola vez las tareas periódicas (las mismas que el servicio corre cada 5 min):
// vencer reservas, conciliar pagos en proceso y reintentar correos y avisos de Telegram.
//   npx tsx scripts/run-jobs.ts
// Lo usan las pruebas automáticas; también sirve para forzarlas a mano (`railway run`).
import { runJobs } from '../src/lib/jobs';

await runJobs();
console.log('Tareas ejecutadas.');
process.exit(0);
