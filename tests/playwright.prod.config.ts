import { defineConfig } from '@playwright/test';

// Revisión de producción: solo lectura. No arranca el entorno local ni crea pedidos.
export default defineConfig({
  testDir: './prod',
  workers: 1,
  retries: 1,
  timeout: 45_000,
  outputDir: '.run/prod/results',
  reporter: [['list'], ['json', { outputFile: '.run/prod/results.json' }]],
});
