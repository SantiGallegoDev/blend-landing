// Arranque de Playwright. Con BLEND_TEST_REUSE=1 usa un entorno que ya esté corriendo
// (`npm run env` en otra terminal), útil para repetir pruebas sin esperar el arranque.
import { API_ORIGIN, MOCKS_ORIGIN, SITE_ORIGIN } from './env';
import { environmentIsUp } from './ports';

export default async function globalSetup() {
  if (process.env.BLEND_TEST_REUSE === '1' && (await environmentIsUp({ api: API_ORIGIN, web: SITE_ORIGIN, mocks: MOCKS_ORIGIN }))) {
    console.log('[entorno] reutilizando el que ya está corriendo');
    return;
  }
  // Import diferido: el Postgres embebido solo se carga cuando de verdad hay que arrancar.
  const { bootEnvironment } = await import('./boot');
  const shutdown = await bootEnvironment();
  return async () => {
    await shutdown();
  };
}
