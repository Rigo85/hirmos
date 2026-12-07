# Interfaz web de Hirmos

Angular y PWA. La compilación y los contratos se gestionan desde la raíz del
monorepo; no es una aplicación Angular independiente.

- [Inicio y requisitos](../../README.md)
- [Desarrollo, proxy y pruebas](../../guides/development.md)
- [Offline y reproducción](../../guides/playback.md)

Desde la raíz: `npm run dev:web`, `npm run build:web` y
`npm run test -w @hirmos/web`. Playwright está configurado en este workspace;
`npm run test:e2e` requiere el servidor y el origen del ensayo preparados.
El service worker corresponde al build de producción, no a `ng serve`.
