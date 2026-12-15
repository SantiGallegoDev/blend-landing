// Arranca el entorno completo de pruebas y devuelve cómo apagarlo:
//   Postgres embebido → migraciones → owner → catálogo → simuladores → backend → web compilada.
// Se usan los scripts reales del proyecto (migrate, create-owner, seed-catalog), así que también
// quedan probados.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import {
  API_ORIGIN, BACKEND_DIR, BACKEND_LOG, DATABASE_URL, DB_NAME, DB_PASSWORD, DB_USER, DELIVERY_FEE, EBOOK_PRICE, EBOOK_SLUG, INITIAL_STOCK,
  MOCKS_ORIGIN, OWNER, PG_DATA_DIR, PORTS, ROOT, RUN_DIR, RUN_ROOT, SEED_INFO, SITE_ORIGIN, SLOT, STORAGE_DIR, WEB_DIST, backendEnv, webEnv,
} from './env';
import { startMocks } from '../mocks/server';
import { freeEnvironmentPorts } from './ports';
import { runNode, startNode, waitFor } from './proc';
import { startStatic } from './static-server';

const TSX = resolve(BACKEND_DIR, 'node_modules/tsx/dist/cli.mjs');
const ASTRO_BACKEND = resolve(BACKEND_DIR, 'node_modules/astro/bin/astro.mjs');
const ASTRO_WEB = resolve(ROOT, 'node_modules/astro/bin/astro.mjs');

const QUINDIO = ['Armenia', 'Buenavista', 'Calarcá', 'Circasia', 'Córdoba', 'Filandia', 'Génova', 'La Tebaida', 'Montenegro', 'Pijao', 'Quimbaya', 'Salento'];

const log = (msg: string) => console.log(`[entorno ${SLOT}] ${msg}`);
async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const out = await fn();
  log(`${label} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  return out;
}

// Candado entre procesos: dos entornos no compilan a la vez (comparten cachés de Astro).
async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const dir = join(RUN_ROOT, `${name}.lock`);
  mkdirSync(RUN_ROOT, { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      // Candado viejo (un proceso que murió): se toma.
      const age = Date.now() - (existsSync(dir) ? statSync(dir).mtimeMs : Date.now());
      if (age > 8 * 60_000) rmSync(dir, { recursive: true, force: true });
      else if (Date.now() - start > 12 * 60_000) throw new Error(`No se pudo tomar el candado ${name}`);
      else await new Promise((r) => setTimeout(r, 1000));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function newestMtime(path: string): number {
  if (!existsSync(path)) return 0;
  const s = statSync(path);
  if (!s.isDirectory()) return s.mtimeMs;
  return Math.max(0, ...readdirSync(path).map((f) => newestMtime(join(path, f))));
}

// El backend compilado se comparte entre entornos: solo se recompila si cambió el código.
function backendNeedsBuild() {
  const entry = join(BACKEND_DIR, 'dist/server/entry.mjs');
  if (!existsSync(entry) || process.env.BLEND_TEST_REBUILD === '1') return true;
  const built = statSync(entry).mtimeMs;
  return ['src', 'astro.config.mjs', 'package.json'].some((p) => newestMtime(join(BACKEND_DIR, p)) > built);
}

const SAMPLE_PDF = Buffer.from(
  `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 51>>stream
BT /F1 18 Tf 20 80 Td (E-book de prueba Blend) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`,
  'latin1',
);

async function prepareDatabase() {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`update variant set stock = ${INITIAL_STOCK} where track_stock`;
    const delivery = { fee: DELIVERY_FEE, cities: QUINDIO, note: '' };
    await sql`insert into setting (key, value) values ('delivery', ${sql.json(delivery)}) on conflict (key) do update set value = excluded.value`;

    // Un e-book publicado con su PDF, guardado igual que lo hace el panel (carpeta local + .type).
    const key = `private/ebooks/${randomUUID()}.pdf`;
    const file = join(STORAGE_DIR, key);
    mkdirSync(join(STORAGE_DIR, 'private/ebooks'), { recursive: true });
    writeFileSync(file, SAMPLE_PDF);
    writeFileSync(`${file}.type`, 'application/pdf');
    const [ebook] = await sql`
      update product set status = 'active', file_key = ${key}, file_name = 'guia-de-prueba.pdf', file_size = ${SAMPLE_PDF.byteLength}
      where slug = ${EBOOK_SLUG} returning id, name`;
    if (!ebook) throw new Error(`El catálogo sembrado no trae el e-book ${EBOOK_SLUG}`);
    await sql`update variant set price = ${EBOOK_PRICE} where product_id = ${ebook.id}`;

    const variants = await sql`
      select v.id, v.name, v.sku, v.price, v.track_stock as "trackStock", p.slug, p.name as product, p.type, p.line
      from variant v join product p on p.id = v.product_id order by p.sort_order, v.sort_order`;
    const bundles = await sql`select id, slug, name, size, price, pricing from bundle`;
    const bundleVariants = await sql`select bundle_id as "bundleId", variant_id as "variantId" from bundle_variant`;
    const info = {
      variants,
      bundles: bundles.map((b) => ({ ...b, variantIds: bundleVariants.filter((bv) => bv.bundleId === b.id).map((bv) => bv.variantId) })),
      ebook: { productId: ebook.id, name: ebook.name, slug: EBOOK_SLUG, variantId: variants.find((v) => v.slug === EBOOK_SLUG)!.id, price: EBOOK_PRICE },
      delivery,
    };
    writeFileSync(SEED_INFO, JSON.stringify(info, null, 2));
  } finally {
    await sql.end();
  }
}

export async function bootEnvironment(): Promise<() => Promise<void>> {
  const children: ChildProcess[] = [];
  const servers: Server[] = [];
  let pg: EmbeddedPostgres | null = null;
  const shutdown = async () => {
    for (const c of children) c.kill();
    for (const s of servers) await new Promise((r) => s.close(() => r(null)));
    if (pg) await pg.stop().catch(() => {});
  };

  try {
    mkdirSync(RUN_DIR, { recursive: true });
    const stale = await freeEnvironmentPorts();
    if (stale) log(`se cerraron ${stale} proceso(s) de un arranque anterior`);
    rmSync(STORAGE_DIR, { recursive: true, force: true });
    rmSync(BACKEND_LOG, { force: true });
    rmSync(SEED_INFO, { force: true });

    await step('Postgres embebido listo', async () => {
      const fresh = !existsSync(join(PG_DATA_DIR, 'PG_VERSION'));
      pg = new EmbeddedPostgres({ databaseDir: PG_DATA_DIR, user: DB_USER, password: DB_PASSWORD, port: PORTS.db, persistent: true, onLog: () => {}, onError: () => {} });
      if (fresh) await pg.initialise();
      await pg.start();
      const admin = postgres(`postgres://${DB_USER}:${DB_PASSWORD}@localhost:${PORTS.db}/postgres`, { max: 1, onnotice: () => {} });
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
      // UTF8 explícito: en Windows el clúster nace en WIN1252 y los emojis de los avisos no entran.
      await admin.unsafe(`create database ${DB_NAME} encoding 'UTF8' template template0`);
      await admin.end();
    });

    servers.push(await step('Simuladores (Mercado Pago, Telegram, Vercel) arriba', () => startMocks()));

    const tsx = (script: string, args: string[] = [], env: Record<string, string> = {}) =>
      runNode([TSX, script, ...args], { cwd: BACKEND_DIR, env: { ...backendEnv, ...env }, label: script });
    await step('Migraciones aplicadas', () => tsx('scripts/migrate.ts'));
    await step('Owner creado', () => tsx('scripts/create-owner.ts', ['--email', OWNER.email, '--name', OWNER.name], { OWNER_PASSWORD: OWNER.password }));
    await step('Catálogo sembrado desde la web', () => tsx('scripts/seed-catalog.ts'));
    await step('Stock, domicilio y e-book de prueba', prepareDatabase);

    if (backendNeedsBuild()) {
      await withLock('backend-build', () => step('Backend compilado', () => runNode([ASTRO_BACKEND, 'build'], { cwd: BACKEND_DIR, env: backendEnv, label: 'backend build' })));
    }
    children.push(startNode(['dist/server/entry.mjs'], { cwd: BACKEND_DIR, env: backendEnv, logFile: BACKEND_LOG }));
    await step('Backend arriba', () => waitFor(`${API_ORIGIN}/healthz`, 'El backend'));

    await withLock('web-build', () =>
      step('Web compilada con el catálogo de pruebas', async () => {
        rmSync(WEB_DIST, { recursive: true, force: true });
        await runNode([ASTRO_WEB, 'build', '--outDir', WEB_DIST], { cwd: ROOT, env: webEnv, label: 'web build', timeoutMs: 600_000 });
      }),
    );
    servers.push(await startStatic(WEB_DIST, PORTS.web));
    await step('Web arriba', () => waitFor(`${SITE_ORIGIN}/`, 'La web'));
    return shutdown;
  } catch (err) {
    await shutdown();
    throw err;
  }
}
