# Backups y recuperación

[Volver al README](../../README.md)

`npm run backup` crea un respaldo **sin cifrar** de una base Hirmos: dump custom,
originales de letras referenciados en el mismo snapshot, configuración elegida
explícitamente y manifiesto SHA-256. Requiere PostgreSQL cliente compatible,
Linux con `findmnt`, Node.js y acceso de lectura a datos/configuración Hirmos.
Aplica todas las migraciones de la versión. El rol de backup necesita además
SELECT/INSERT/UPDATE sobre `backup_status`, y el rol de API solo SELECT sobre ella.
No respalda la música del servidor musical ni descargas guardadas en navegadores.

Configura `HIRMOS_BACKUP_CONFIG` con la ruta absoluta de un JSON basado en
`config.example.json`, y `HIRMOS_BACKUP_DATABASE_URL` con la conexión
privada. Guarda ambos fuera del repositorio. Incluye en `files` los archivos
runtime necesarios para restaurar, especialmente la clave de cifrado de
credenciales de fuentes; `release` identifica la versión desplegada.

El destino debe estar dentro de un volumen montado distinto de `/`, separado de
la caché, y su nombre comenzar por `hirmos-backups`. Si falta montaje, falla sin
escribir en la partición del sistema. Los backups contienen datos sensibles:
restringe acceso al volumen. Se solicitan permisos privados, pero no todos los
filesystems los respetan; **esto no sustituye cifrado ni copia externa**.

Publica la copia solo tras verificar archivos/hashes y `pg_restore --list`.
Mantiene 14 representantes diarios, 8 semanales y 6 mensuales sin duplicarlos;
rota únicamente generaciones verificadas propias y aborta ante archivos ajenos.
Los `.pending-*` de fallos quedan para inspección manual, nunca se consideran
válidos. `--list` no reemplaza una restauración real periódica en una base aislada.
El lock PostgreSQL impide respaldos solapados y libera al morir el proceso.

`deploy/hirmos-backup.service.example` y `.timer.example` son **plantillas**, no
instalación automática. Ajusta usuario, runtime y rutas antes de instalar. No se
incluye todavía restauración productiva automatizada. Una copia en el mismo host
no protege contra perder todo el equipo.

## Recuperación controlada

No restaures sobre una base en uso ni arranques la aplicación inmediatamente
después de importar el dump.

**Límite actual:** `prepare-restored.sql` prepara sesiones, correo, reproducción
y trabajos generales, pero no cancela las conexiones/entregas ListenBrainz ni
las entregas de reportes de metadatos. Un snapshot puede contener autorizaciones
revocadas o entregas completadas después del respaldo. Mantén la copia aislada,
sin API/workers ni salida a terceros, hasta revisar esas tablas y adecuar la
preparación. Ejecutar la utilidad no acredita una restauración lista para activar.

Procedimiento de preparación:

1. Usa una copia confiable, verifica su manifiesto con `verifyBackup` de
   `tools/backup/backup.mjs` y comprueba la versión de aplicación/migraciones.
   Un dump puede ejecutar SQL: sus hashes detectan corrupción, no acreditan su
   procedencia. Usa clientes PostgreSQL de la misma versión mayor que el servidor
   de origen para este procedimiento; no supongas compatibilidad hacia atrás.
2. Crea una base **nueva, vacía y aislada**, llamada `hirmos_restore_<identificador>`.
   No conectes API, workers ni correo a ella. Restaura con `pg_restore`, usando
   `--single-transaction --exit-on-error --no-owner --no-acl`. Confirma el destino
   explícitamente y prepara los roles/grants exclusivos de Hirmos por separado.
3. Recupera la configuración privada sin imprimirla ni copiarla al repositorio.
   En una caché nueva, copia cada `lyrics/<hash>` del backup a
   `objects/sha256/<primeros 2>/<siguientes 2>/<hash>` y verifica su SHA-256.
   Comprueba que la clave respaldada permite descifrar las credenciales; no
   reemplaces archivos ni configuración de una instancia existente.
4. Define `HIRMOS_RESTORE_DATABASE_URL` de forma privada apuntando a esa copia y
   ejecuta `node tools/backup/prepare-restored.mjs --confirm-database hirmos_restore_<identificador>`.
   Rechaza otros nombres, discrepancias y clientes ya conectados. Revoca sesiones,
   invitaciones y recuperaciones anteriores, cancela correos pendientes y libera
   leases, dejando la reproducción pausada y conservando cola/posición. Conserva
   estadísticas, playlists, favoritos y recibos de idempotencia. Un fallo de
   esquema revierte toda esta preparación. La comprobación de conexiones no
   sustituye mantener la copia aislada durante el procedimiento.
5. Valida integridad, contenidos y permisos antes de autorizar la promoción.
   Revisa usuarios/contraseñas/accesos modificados después del snapshot: una copia
   antigua no puede conocer esas revocaciones. Reactivar servicio y programadores
   es otra operación; esta herramienta no cambia PM2 ni conexiones de producción.

`npm run test:backup:pg` ensaya backup y restore completos con datos sintéticos,
configuración, letras, estado de acceso y colecciones, y limpia sus bases y
archivos temporales. Requiere `HIRMOS_TEST_DATABASE_URL` en loopback, base
`hirmos_core_test`, clientes PG compatibles y un destino temporal montado.
La copia representa el instante del snapshot, no los cambios posteriores;
la prueba no equivale a una restauración productiva ni a una tarea mensual activa.

Los administradores pueden consultar `/admin/backups`: último intento, etapa,
fecha del snapshot verificado, tamaño y duración. Avisa tras 36 horas sin copia
nueva. Un único registro PostgreSQL conserva el último éxito aunque falle un
intento posterior; el bloqueo del trabajo distingue ejecución activa de un corte.
Un fallo de retención posterior a publicar una copia se muestra como advertencia,
no borra el último éxito. No expone rutas, conexión ni errores crudos.

El panel se actualiza cada minuto mientras está visible, no instala la tarea ni
envía correo. Si el proceso no llega a conectar a PostgreSQL o leer su configuración,
no puede registrar ese intento: revisar también el registro de la tarea. El
estado acredita la verificación al crear la copia, no su integridad continua ni
una restauración posterior. El respaldo contiene un estado de trabajo en curso;
tras restaurar se verá interrumpido hasta ejecutar un nuevo respaldo.

