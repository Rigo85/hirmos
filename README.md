# Hirmos

> Tu música, sin perder el hilo.

Hirmos es un reproductor web y PWA para bibliotecas OpenSubsonic, con adaptador
para Navidrome. Cada usuario tiene su propia cuenta, favoritos, playlists y una sesión de
reproducción que puede controlar desde varios
navegadores. **Reproducir aquí** transfiere la reproducción al dispositivo elegido.

## Qué puedes hacer

- Explorar artistas, álbumes y canciones; buscar, marcar favoritos y crear playlists.
- Editar la cola, repetir, barajar y continuar la sesión en otro dispositivo.
- Descargar originales para escuchar offline, con cola y biblioteca locales.
- Consultar letras, actividad e historial de escucha.
- Enriquecer artistas con fotos, biografías, géneros, relacionados y Populares.
- Vincular tu cuenta de ListenBrainz para reportar escuchas nuevas, si lo autorizas.
- Administrar invitaciones, cuentas, sesiones y el estado de los respaldos.

El diseño se adapta a escritorio y móvil. El cliente Android nativo está en
desarrollo; todavía no ofrece paridad con la PWA.

## Cómo funciona

La interfaz usa Angular; la API, Fastify y Socket.IO. PostgreSQL conserva el
estado durable y coordina los trabajos. No se requiere Redis. La fuente musical
sigue siendo la autoridad del catálogo y del audio; Hirmos no hospeda la colección.

Online hay un solo dispositivo con permiso para reportar progreso autoritativo.
Offline es una sesión local independiente: recuperar Internet no cambia de modo
ni sustituye la cola online. La reproducción con pantalla apagada y la conservación
del almacenamiento siguen sujetas a las restricciones del navegador.

El enriquecimiento independiente usa una copia SQL de MusicBrainz para identidad
y datos relacionados con ella, Wikipedia/Wikimedia para textos e imágenes y
ListenBrainz para rankings y relacionados. Se habilita explícitamente: el valor
predeterminado de configuración sigue siendo `legacy`. No garantiza una ficha
completa para cada artista ni instala el actualizador de MusicBrainz.

## Empezar

Para desarrollo necesitas Node.js **24.15 o posterior**, npm y PostgreSQL.
El Compose incluido prepara PostgreSQL 17 local y requiere Docker Compose.
También necesitas una fuente OpenSubsonic para reproducir tu música.

Desde la raíz de este repositorio:

```bash
npm ci
npm run build
```

Continúa con **[Desarrollo local](guides/development.md)** para crear la base,
cargar el entorno, aplicar migraciones, crear el administrador y conectar la
fuente. Compilar por sí solo no configura una instancia.

## Guías

| Necesito… | Documentación |
| --- | --- |
| Levantar API y web; ejecutar pruebas | [Desarrollo local](guides/development.md) |
| Configurar una instancia y actualizarla | [Despliegue](guides/deployment.md) |
| Entender offline, continuidad y envío de escuchas | [Reproducción y ListenBrainz](guides/playback.md) |
| Configurar proveedores y revisar identidades/Populares | [Metadatos](guides/metadata.md) |
| Preparar el lector SQL de MusicBrainz | [Perfil y permisos SQL](tools/musicbrainz-sql/README.md) |
| Crear y verificar respaldos; preparar una restauración | [Backups](tools/backup/README.md) |
| Importar historial interno | [Administración](guides/administration.md) |
| Separar imágenes FLAC/APE con CUE | [Divisor CUE](tools/cue-splitter/README.md) |

## Estructura

```text
apps/web             Interfaz Angular y PWA
apps/api             API, sockets y workers
packages/contracts   Contratos compartidos entre clientes y API
packages/domain      Reglas del dominio
database/migrations  Esquema PostgreSQL versionado
guides               Guías públicas por tarea
scripts              Utilidades administrativas y pruebas
tools                Backup, perfil SQL, divisor CUE y laboratorio de audio
```

## Estado y límites

Estas páginas describen el código del repositorio; un push no despliega una
instancia. Los proveedores externos pueden fallar o carecer de datos. Las pruebas
automatizadas no certifican reproducción prolongada en todos los teléfonos.
El actualizador diario independiente de MusicBrainz y la paridad Android siguen
pendientes. Las credenciales y la configuración de cada instalación se conservan
fuera del repositorio.

## Licencia

GNU Affero General Public License, exclusivamente versión 3:
[AGPL-3.0-only](LICENSE).
