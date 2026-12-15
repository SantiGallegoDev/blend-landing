// Apaga un entorno que quedó corriendo:  npm run env:stop   (BLEND_TEST_SLOT elige cuál)
import { SLOT } from './env';
import { freeEnvironmentPorts } from './ports';

const killed = await freeEnvironmentPorts();
console.log(killed ? `Entorno ${SLOT} apagado (${killed} proceso(s)).` : `El entorno ${SLOT} no estaba corriendo.`);
