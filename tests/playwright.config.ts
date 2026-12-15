import { defineConfig, devices } from '@playwright/test';
import { ADMIN_ORIGIN, OWNER_STATE, RUN_DIR, SITE_ORIGIN } from './setup/env';

// Un solo worker: las pruebas comparten base de datos, stock y simuladores.
export default defineConfig({
  testDir: '.',
  globalSetup: './setup/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: `${RUN_DIR}/results`,
  reporter: [['list'], ['html', { outputFolder: `${RUN_DIR}/report`, open: 'never' }], ['json', { outputFile: `${RUN_DIR}/results.json` }]],
  use: { locale: 'es-CO', timezoneId: 'America/Bogota', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'api', testMatch: /api[\\/].*\.spec\.ts$/ },
    { name: 'web', testMatch: /web[\\/].*\.spec\.ts$/, use: { ...devices['Desktop Chrome'], baseURL: SITE_ORIGIN } },
    { name: 'acceso', testMatch: /admin[\\/].*\.setup\.ts$/, use: { ...devices['Desktop Chrome'], baseURL: ADMIN_ORIGIN } },
    { name: 'admin', testMatch: /admin[\\/].*\.spec\.ts$/, dependencies: ['acceso'], use: { ...devices['Desktop Chrome'], baseURL: ADMIN_ORIGIN, storageState: OWNER_STATE } },
  ],
});
