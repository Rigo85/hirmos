# Desarrollo local

[Volver al README](../README.md)

Ejecuta los comandos desde la raíz del repositorio. Requisitos: Node.js >=24.15,
npm (versión fijada en `package.json`) y Docker Compose para la base incluida.
El contenedor es exclusivo de desarrollo; sus credenciales públicas no sirven
para una instalación expuesta. No uses una base productiva para estas pruebas.

## Base, dependencias y entorno

```bash
docker compose -f compose.dev.yml up -d --wait
npm ci
npm run build
```

La API lee `process.env`: **no carga `.env` automáticamente**. `.env.example`
describe las opciones, pero contiene valores de ejemplo y claves opcionales
vacías que deben omitirse si no se usan. Para crear un entorno local mínimo:

```bash
node --input-type=module <<'JS'
import {randomBytes} from 'node:crypto';
import {writeFileSync} from 'node:fs';
writeFileSync('.env.local', [
  'NODE_ENV=development',
  'HOST=127.0.0.1',
  'PORT=3013',
  'PUBLIC_ORIGIN=http://localhost:4200',
  'DATABASE_URL=postgres://hirmos_app:hirmos-dev-only@127.0.0.1:55432/hirmos',
  'DATA_ENCRYPTION_KEY=' + randomBytes(32).toString('base64url'),
  'HIRMOS_CACHE_DIR=' + process.cwd() + '/.local-cache',
  'HIRMOS_METADATA_MODE=legacy',
  ''
].join('\n'), {mode:0o600, flag:'wx'});
JS
```

El comando rechaza sobrescribir un entorno existente. Conserva la clave: cambiarla
impide descifrar credenciales ya guardadas. Mantén `.env.local` y `.local-cache/`
fuera de Git; comprueba tus exclusiones antes de añadir archivos.
No incluyas `MIGRATION_DATABASE_URL` con valores de ejemplo: si existe, el migrador
la usa antes que `DATABASE_URL`.

```bash
node --env-file=.env.local --run db:migrate
HIRMOS_BOOTSTRAP_EMAIL=admin@example.test node --env-file=.env.local --run auth:bootstrap-admin
```

El bootstrap solicita una contraseña de al menos 12 caracteres por entrada
estándar. No la pases como argumento ni la guardes en el repositorio.

## Conectar la biblioteca

Crea un archivo privado, fuera del repositorio, con este formato:

```text
URL=https://music.example.test
USER=example-user
PASS=example-password
```

Con la API ya compilada:

```bash
HIRMOS_SOURCE_CREDENTIALS_FILE=/private/source.credentials node --env-file=.env.local --run source:configure
```

Sustituye la ruta y los valores por los de tu fuente. La utilidad configura y
comprueba el adaptador; no copia audio. Las credenciales se guardan cifradas.
La clave de Hirmos no sustituye la contraseña del servidor musical.

## Arrancar

En una terminal:

```bash
node --env-file=.env.local --run dev:api
```

En otra:

```bash
npm run dev:web
```

Web: http://localhost:4200. API: http://127.0.0.1:3013.
El proxy web deriva `/api`, `/health` y `/socket.io` a la API. Los puertos están
definidos en el entorno y en `apps/web/proxy.conf.json`; deben corresponderse.
SMTP es opcional para desarrollar, pero invitaciones y recuperación necesitan
un proveedor de correo configurado para entregar mensajes.

`ng serve` no acredita apertura offline: prueba el build de producción, servido
en HTTPS o loopback, y prepara el service worker con conexión antes de cortar red.
El enriquecimiento independiente tiene [requisitos adicionales](metadata.md).

## Verificación

```bash
npm run build
npm run typecheck
npm test
```

Las pruebas unitarias no reemplazan las suites PostgreSQL, navegador ni dispositivo.
Para las transaccionales, prepara **otra** base local desechable llamada
`hirmos_core_test`, configura `HIRMOS_TEST_DATABASE_URL` y compila la API.
Los scripts validan destino y usan esquemas temporales; no apuntarlos a dev con
datos de trabajo ni a producción.

| Área | Comandos desde la raíz |
| --- | --- |
| Reproducción, cola y playlists | `npm run test:playback:pg`, `npm run test:queue:pg`, `npm run test:playlists:pg`, `npm run test:repeat:pg`, `npm run test:unique:pg` |
| Sesiones y cuentas | `npm run test:sessions:pg`, `npm run test:accounts:pg` |
| Escuchas LB | `node scripts/test-scrobbling.mjs` |
| Offline | `npm run test:offline-listens:pg`, `npm run test:offline-listens:browser`, `npm run test:downloads` |
| Shell PWA | `npm run build:web && npm run test:offline-shell` |
| Caché y respaldos | `npm run test:cache:pg`, `npm run test:backup`, `npm run test:backup:pg` |

Las suites de metadatos pueden exigir `hirmos_metadata_test` y fixtures privados
según el script: revisa sus guardas antes de ejecutarlas. No publiques esos datos.
`test:backup:pg` crea dos bases adicionales con prefijos de prueba y requiere
CREATEDB, clientes PostgreSQL compatibles y un volumen temporal montado.

Para navegador, `npm run test:e2e` ejecuta Playwright con Chrome; no arranca la API.
El origen se define con `HIRMOS_E2E_ORIGIN`. El fixture
`scripts/serve-playback-fixture.mjs` usa la base sintética migrada, puertos 3313/3314
y audio generado. Sus opciones `--track-layout` y `HIRMOS_FIXTURE_CATALOG_FILE`
sirven para pruebas de presentación; sus recientes artificiales no validan
estadísticas musicales. Consulta las guardas de cada archivo en `apps/web/e2e/`.
