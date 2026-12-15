// Entorno de pruebas. Todo corre en esta máquina: base de datos propia, simuladores de
// Mercado Pago, Telegram y Vercel, y correos que solo se imprimen. Nada toca producción.
//
// BLEND_TEST_SLOT (0, 1, 2…) mueve puertos y carpetas para poder tener varios entornos a la vez.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const SLOT = Number(process.env.BLEND_TEST_SLOT ?? 0);
export const TESTS_DIR = resolve(here, '..');
export const ROOT = resolve(TESTS_DIR, '..');
export const BACKEND_DIR = resolve(ROOT, 'backend');
export const RUN_ROOT = resolve(TESTS_DIR, '.run');
export const RUN_DIR = resolve(RUN_ROOT, `slot-${SLOT}`);

export const PORTS = { backend: 4400 + SLOT * 10, web: 4321 + SLOT * 10, mocks: 4500 + SLOT * 10, db: 5544 + SLOT };
export const ADMIN_ORIGIN = `http://localhost:${PORTS.backend}`;
export const API_ORIGIN = ADMIN_ORIGIN;
export const SITE_ORIGIN = `http://localhost:${PORTS.web}`;
export const MOCKS_ORIGIN = `http://localhost:${PORTS.mocks}`;

export const DB_USER = 'blend';
export const DB_PASSWORD = 'blend';
export const DB_NAME = 'blend_test';
export const DATABASE_URL = `postgres://${DB_USER}:${DB_PASSWORD}@localhost:${PORTS.db}/${DB_NAME}`;
export const PG_DATA_DIR = resolve(RUN_DIR, 'pg');

export const MP_ACCESS_TOKEN = 'TEST-mock-access-token';
export const MP_WEBHOOK_SECRET = 'mock-webhook-secret-0123456789abcdef';
export const TELEGRAM_BOT_TOKEN = '123456:MOCK-TELEGRAM-TOKEN';
export const TELEGRAM_BOT_USERNAME = 'blend_pruebas_bot';
export const TEAM_EMAIL = 'equipo@blend.test';

// Cuenta owner que crea el arranque (con el script real create-owner).
export const OWNER = { email: 'owner@blend.test', name: 'Olga Owner', password: 'Clave-Muy-Segura-2026!' };

export const BACKEND_LOG = resolve(RUN_DIR, 'backend.log');
export const STORAGE_DIR = resolve(RUN_DIR, 'storage');
export const WEB_DIST = resolve(RUN_DIR, 'web-dist');
// Sesión del owner (cookies) y su secreto TOTP, que guarda admin/00-acceso.setup.ts.
export const OWNER_STATE = resolve(RUN_DIR, 'owner-state.json');
export const OWNER_TOTP = resolve(RUN_DIR, 'owner-totp.json');
// Datos que deja el arranque para las pruebas (ids del catálogo sembrado).
export const SEED_INFO = resolve(RUN_DIR, 'seed.json');

// E-book que el arranque deja publicado con un PDF de prueba.
export const EBOOK_SLUG = 'borrador-01';
export const EBOOK_PRICE = 29000;
export const DELIVERY_FEE = 7000;
export const INITIAL_STOCK = 40;

export const backendEnv: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL,
  ADMIN_ORIGIN,
  API_ORIGIN,
  SITE_ORIGIN,
  BETTER_AUTH_SECRET: 'secreto-solo-para-pruebas-locales-0123456789',
  // Vacío: los correos se imprimen en el log del backend (y quedan en email_log).
  RESEND_API_KEY: '',
  // Permite simular distintas IP en las pruebas de límites.
  CLIENT_IP_HEADER: 'x-forwarded-for',
  MAIL_FROM: 'Blend Pruebas <pruebas@blend.test>',
  ORDERS_NOTIFY_EMAIL: TEAM_EMAIL,
  STORAGE_DIR,
  S3_BUCKET: '',
  MP_ACCESS_TOKEN,
  MP_WEBHOOK_SECRET,
  MP_API_BASE: `${MOCKS_ORIGIN}/mp`,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_API_BASE: `${MOCKS_ORIGIN}/tg`,
  VERCEL_DEPLOY_HOOK_URL: `${MOCKS_ORIGIN}/vercel/hook`,
  // Las tareas periódicas se apagan: las pruebas las disparan con scripts/run-jobs.ts.
  BLEND_JOBS: 'off',
  HOST: '127.0.0.1',
  PORT: String(PORTS.backend),
};

export const webEnv: Record<string, string> = {
  BLEND_API_URL: API_ORIGIN,
  BLEND_CHECKOUT: 'on',
};
