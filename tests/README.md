# Pruebas automáticas de Blend

Prueban todo el sistema de punta a punta: la API pública, el checkout, los pagos, las tareas
periódicas, la entrega de e-books, la tienda web en un navegador real y el panel de administración.

Todo corre **en este computador**, contra una copia local del sistema. Nada toca producción:
no se crean pedidos reales, no se cobra nada y no se envían correos.

## Cómo correrlas

Doble clic en `probar.cmd` (o desde una terminal):

| Comando | Qué corre |
| --- | --- |
| `probar.cmd` | Todo (API, web y panel). Al final abre el informe en el navegador. |
| `probar.cmd api` | Solo API, checkout, pagos, tareas y e-books (unos 15 segundos de pruebas). |
| `probar.cmd web` | Solo la tienda web en el navegador. |
| `probar.cmd admin` | Solo el panel. |
| `probar.cmd prod` | Revisión de producción, **solo lectura** (ver abajo). |

La primera vez tarda unos minutos: compila el backend y la web, y crea la base de datos de pruebas.

Con Node en el PATH también sirve `npm test`, `npm run test:api`, etc. dentro de `tests/`.

## Qué se levanta en local

| Pieza | Cómo |
| --- | --- |
| Base de datos | Postgres embebido (no necesita Docker), vacío en cada arranque |
| Backend (API + panel) | El real, compilado, en `http://localhost:4400` |
| Web | La real, compilada con el catálogo de pruebas, en `http://localhost:4321` |
| Mercado Pago | Simulador en `http://localhost:4500`: crea órdenes, muestra una página de pago con botones (aprobado, rechazado, pendiente) y manda el aviso firmado igual que el real |
| Telegram y Vercel | Simuladores que solo anotan lo que les llega |
| Correos | No salen: quedan en la tabla `email_log` y en el registro del backend |

Datos de prueba: el catálogo de la web, 40 unidades de cada bebida, domicilio a $7.000 y un e-book
activo con un PDF de muestra. Usuario del panel: `owner@blend.test` (la clave está en `setup/env.ts`).

## Qué cubre

- `api/01-publico` — catálogo, stock en vivo, fotos, CORS, cabeceras de seguridad.
- `api/02-checkout` — validaciones, totales calculados en el servidor, reserva de stock, combos,
  límites de intentos, consulta pública del pedido.
- `api/03-pagos` — aprobado, rechazado, reintento, PSE pendiente, avisos repetidos o falsos,
  firma inválida, monto o moneda distintos, reembolsos.
- `api/04-tareas` — reservas vencidas, avisos perdidos, conciliación, reintentos de correos y de
  avisos de Telegram.
- `api/05-ebooks` — enlace de descarga, límite de 5 descargas, vencimiento, que el PDF no sea público.
- `web/` — navegación, producto, combos, carrito y compra completa en el navegador (también en móvil).
- `admin/` — inicio de sesión con código, dashboard, pedidos, productos, inventario, entregas,
  usuarios y permisos, alertas, actividad y publicar.

## Revisión de producción (`probar.cmd prod`)

Hace solo peticiones de lectura a `univerxoblend.com`: que las páginas carguen, que la API esté
viva, que el catálogo tenga precios, fotos, stock y domicilio, y que el panel pida iniciar sesión.
**No prueba un pago real**: eso solo se confirma con una compra de verdad (y su reembolso).

## Para trabajar en las pruebas

- `npm run env` deja el entorno arriba para explorarlo a mano; `npm run env:stop` lo apaga.
- Con el entorno arriba, `BLEND_TEST_REUSE=1 npx playwright test --project=api` corre sin esperar el arranque.
- `BLEND_TEST_SLOT=1` (o 2, 3…) levanta otro entorno aislado en otros puertos, para correr en paralelo.
- `BLEND_TEST_REBUILD=1` fuerza a recompilar el backend.
- Los resultados quedan en `.run/slot-0/` (informe HTML, trazas y capturas de lo que falle).
- Las pruebas comparten base de datos y corren una por una; cada una deja el estado como lo encontró.

## Fallos conocidos del sistema

Cuando una prueba demuestra un fallo real de la aplicación que todavía no se arregla, se marca con
`test.fail()` y un comentario que lo explica. Mientras el fallo exista, la prueba cuenta como "pasó"
(falla como se espera). Al arreglarlo, Playwright avisa que la prueba "debía fallar y pasó": ahí se
quita el `test.fail()` y queda como prueba normal.

Los 13 fallos que encontró la primera corrida (15 dic 2026) ya están corregidos; sus pruebas quedaron
como pruebas normales, con un comentario "CORREGIDO" que cuenta cómo fallaba antes.
