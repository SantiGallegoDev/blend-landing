import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

// Sin e-books publicados, /digital es solo una lista de espera: queda fuera del sitemap hasta que
// salga el primero. Se sabe al terminar el build: si se generó alguna ficha /digital/<e-book>.
// (Va antes de sitemap() en la lista para que su aviso llegue primero.)
let ebooksPublished = false;
const detectEbooks = {
  name: 'blend-detect-ebooks',
  hooks: {
    'astro:build:done': ({ pages }) => {
      ebooksPublished = pages.some((page) => /^\/?digital\/[^/]+\/?$/.test(page.pathname));
    },
  },
};

// Fecha de esta publicación: el sitio se vuelve a generar cuando cambia el catálogo.
const builtAt = new Date().toISOString();

export default defineConfig({
  site: 'https://www.univerxoblend.com',
  output: 'static',
  compressHTML: true,
  // El CSS total pesa ~7 KB: incrustarlo evita peticiones que bloquean el primer render.
  build: { inlineStylesheets: 'always' },
  integrations: [
    detectEbooks,
    sitemap({
      // Páginas internas o aún en borrador legal: fuera del sitemap.
      filter: (page) =>
        !/\/(brand|terminos|privacidad|carrito|pedido)\/?$/.test(page) && (ebooksPublished || !/\/digital\/?$/.test(page)),
      // La misma forma que la dirección canónica y los enlaces internos: sin barra final.
      serialize: (item) => {
        const url = new URL(item.url);
        if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
        return { ...item, url: url.toString(), lastmod: builtAt };
      },
    }),
  ],
});
