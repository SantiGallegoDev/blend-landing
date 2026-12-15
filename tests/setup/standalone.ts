// Deja el entorno de pruebas corriendo hasta que se cierre con Ctrl+C:  npm run env
// Sirve para explorar a mano (web, panel, simulador de pago) o para correr pruebas con BLEND_TEST_REUSE=1.
import { bootEnvironment } from './boot';
import { ADMIN_ORIGIN, MOCKS_ORIGIN, OWNER, SITE_ORIGIN } from './env';

const shutdown = await bootEnvironment();
console.log(`\nEntorno listo.\n  Web:        ${SITE_ORIGIN}\n  Panel:      ${ADMIN_ORIGIN}/admin  (${OWNER.email} / ${OWNER.password})\n  Simulador:  ${MOCKS_ORIGIN}/_control/state\n\nCtrl+C para apagar.\n`);
const stop = async () => {
  await shutdown();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 60_000);
