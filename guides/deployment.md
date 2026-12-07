# Configuración y despliegue

[Volver al README](../README.md)

La aplicación necesita PostgreSQL, almacenamiento para caché y una fuente musical.
El modo independiente añade una base MusicBrainz de solo lectura, separada de la
base de estado de Hirmos. API y workers se ejecutan en el mismo proceso; no se
requiere Redis ni un worker externo para ListenBrainz.

## Configuración privada

Usa `.env.example` como referencia, no como configuración lista para producción.
La API solo lee variables del proceso. La plantilla PM2 lee un archivo privado
indicado por `HIRMOS_ENV_FILE`, acepta las claves de su lista y no interpreta
expresiones de shell. Revisa la plantilla antes de utilizar un archivo compartido
con herramientas administrativas: por ejemplo, `MIGRATION_DATABASE_URL` pertenece
al migrador, no al entorno PM2.

| Variables | Uso |
| --- | --- |
| `DATABASE_URL` | Rol de ejecución de Hirmos, con permisos de dominio y sin permisos administrativos globales. |
| `MIGRATION_DATABASE_URL` | Rol migrador, solo durante la actualización del esquema. |
| `DATA_ENCRYPTION_KEY` | 32 bytes en base64url para credenciales y mensajes cifrados; conservar en el respaldo privado. |
| `HOST`, `PORT`, `PUBLIC_ORIGIN`, `TRUSTED_PROXIES` | Escucha local, origen público y proxies autorizados. |
| `HIRMOS_CACHE_DIR`, `HIRMOS_CACHE_MAX_GB` | Directorio exclusivo y cuota de caché. |
| `SMTP_*`, `MAIL_FROM` | Correo; la contraseña se lee desde `SMTP_APP_PASSWORD_FILE`. |
| `HIRMOS_METADATA_MODE` | `legacy` por defecto; `independent` requiere configuración explícita de proveedores. |
| `MUSICBRAINZ_DATABASE_URL`, `LISTENBRAINZ_TOKEN_FILE` | Lector SQL y credencial de consultas de metadatos; no conectan cuentas personales de escuchas. |
| `GOOGLE_TRANSLATION_KEY_FILE`, `TRANSLATION_DAILY_CHARACTERS` | Traducción opcional de biografías; máximo configurable 10.000 caracteres/día. |
| `HIRMOS_METADATA_REPORT_FILE` | Reportes opcionales, con `startAt` explícito para no enviar pases históricos. |

No distribuyas secretos al navegador ni a clientes Android. Las fuentes y su
configuración son administrativas; cada usuario de Hirmos tiene identidad propia.

## Publicar una versión

1. Compila y verifica el código. Usa `npm ci` sin omitir las dependencias nativas
   opcionales de `sharp` correspondientes al servidor.
2. Crea y verifica un [respaldo](../tools/backup/README.md) antes de migrar.
3. Detén los escritores de la versión anterior. Aplica **todas las migraciones
   de la versión a desplegar** con `npm run db:migrate`, desde el repositorio,
   proporcionando el entorno del migrador. El código actual incluye 0054.
   No edites migraciones aplicadas: se comprueba su checksum.
4. Revisa permisos del rol de ejecución sobre los objetos nuevos: migrar con un
   propietario distinto no concede automáticamente permisos al rol de la API.
5. Despliega API, contratos y build web de la misma revisión. Adapta las plantillas
   `deploy/pm2/ecosystem.config.example.cjs` y `deploy/nginx/hirmos.conf.example`
   a recursos exclusivos. Son ejemplos, no un instalador.
6. Verifica `/health/ready`, autenticación, biblioteca, audio, sockets y los archivos
   del manifiesto PWA. Conserva temporalmente los assets con hash de la versión
   anterior para las pestañas que todavía los usan.

Un push no despliega. Una reversión de código tampoco deshace el esquema ni los
datos escritos después del respaldo. Mantén dev separado y valida allí primero.
Las pestañas con un protocolo incompatible requieren recarga; no borres sus datos
del sitio para actualizarlas, porque contienen descargas locales.

## Metadatos y reportes

La migración del esquema no habilita proveedores ni adjudica artistas. Sigue
[Metadatos](metadata.md) y el perfil SQL antes de activar `independent`.
Un pase desde cero de enriquecimiento es una operación diferente de una
actualización: no sustituye la base ni borra cuentas, colas, actividad o decisiones
manuales. No combines escritores antiguos con el modo independiente.

Los reportes se configuran según `tools/musicbrainz-sql/README.md`. SMTP reutiliza
el proveedor de correo; Telegram es opcional. Un envío incierto no debe repetirse
como si se hubiera confirmado su fracaso. Configurar un canal no conecta usuarios
a ListenBrainz: esa autorización se da por cuenta en **Mi cuenta**.
