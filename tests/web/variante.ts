// Otra copia de la tienda, compilada con un catálogo distinto al sembrado. Sirve para probar lo que
// depende de los datos del panel (sin e-books publicados, combos de un solo sabor y sin descripción,
// otra tarifa de domicilio, otros municipios) sin tocar la base de datos ni la copia principal.
//
// El catálogo real de pruebas se lee de la API local, se le aplican los cambios y se sirve desde una
// API de mentira en un puerto libre; la tienda se compila contra ella en otra carpeta y se sirve en
// otro puerto. Todo queda en esta máquina.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { API_ORIGIN, ROOT, RUN_DIR, RUN_ROOT, webEnv } from '../setup/env';
import { startStatic } from '../setup/static-server';

export type Catalog = {
  products: { id: string; slug: string; type: 'drink' | 'ebook'; name: string; variants: { id: string; name: string; price: number }[]; [k: string]: unknown }[];
  bundles: {
    id: string;
    slug: string;
    name: string;
    description: string;
    size: number;
    pricing: 'fixed' | 'per_item';
    price: number;
    prices: Record<string, number>;
    featured: boolean;
    order: number;
    image: unknown;
    variantIds: string[];
  }[];
  delivery: { fee: number | null; cities: string[]; note: string };
};

export type VariantSite = {
  // Dirección de la copia (http://localhost:puerto).
  origin: string;
  // El catálogo con el que se compiló.
  catalog: Catalog;
  // HTML de una página de la copia.
  html: (path: string) => Promise<{ status: number; text: string }>;
  close: () => Promise<void>;
};

const port = (server: http.Server) => (server.address() as AddressInfo).port;
const closeServer = (server: http.Server) => new Promise<void>((done) => server.close(() => done()));

// El mismo candado que toma el arranque del entorno para compilar la web (setup/boot.ts): dos
// compilaciones no corren a la vez en esta copia del repositorio porque comparten las cachés de Astro.
async function withBuildLock<T>(fn: () => Promise<T>): Promise<T> {
  const dir = join(RUN_ROOT, 'web-build.lock');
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
      else if (Date.now() - start > 5 * 60_000) throw new Error('No se pudo tomar el candado web-build');
      else await new Promise((r) => setTimeout(r, 1000));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function astroBuild(outDir: string, env: Record<string, string>): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve(ROOT, 'node_modules/astro/bin/astro.mjs'), 'build', '--outDir', outDir], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`La compilación de la copia falló (código ${code}):\n${output.slice(-3000)}`))));
  });
}

// Compila y sirve la copia. `change` recibe el catálogo de pruebas y lo modifica.
export async function buildVariant(name: string, change: (catalog: Catalog) => void): Promise<VariantSite> {
  const catalog = (await (await fetch(`${API_ORIGIN}/api/catalog`)).json()) as Catalog;
  change(catalog);

  // API de mentira: el catálogo cambiado y el stock de verdad (la web compilada los pide a esta dirección).
  const api = http.createServer((req, res) => {
    const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
    if (req.url === '/api/catalog') {
      res.writeHead(200, headers).end(JSON.stringify(catalog));
    } else if (req.url === '/api/stock') {
      fetch(`${API_ORIGIN}/api/stock`)
        .then(async (real) => res.writeHead(real.status, headers).end(await real.text()))
        .catch(() => res.writeHead(502, headers).end('{}'));
    } else {
      res.writeHead(404, headers).end('{}');
    }
  });
  await new Promise<void>((done, fail) => {
    api.once('error', fail);
    api.listen(0, '127.0.0.1', () => done());
  });

  const dir = resolve(RUN_DIR, `web-${name}`);
  try {
    await withBuildLock(async () => {
      rmSync(dir, { recursive: true, force: true });
      await astroBuild(dir, { ...webEnv, BLEND_API_URL: `http://localhost:${port(api)}` });
    });
  } catch (err) {
    await closeServer(api);
    throw err;
  }
  const web = await startStatic(dir, 0);
  const origin = `http://localhost:${port(web)}`;

  return {
    origin,
    catalog,
    html: async (path) => {
      const res = await fetch(`${origin}${path}`);
      return { status: res.status, text: await res.text() };
    },
    close: async () => {
      await Promise.all([closeServer(web), closeServer(api)]);
    },
  };
}

// Texto visible de un HTML (sin etiquetas, estilos ni scripts), con los espacios normalizados.
export function visibleText(html: string): string {
  return html
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}
