# Administración y herramientas

[Volver al README](../README.md)

## Cuentas y sesiones

**Mi cuenta** permite gestionar sesiones de navegador y cambiar contraseña.
Cerrar otras sesiones conserva cola, playlists e historial. Cambiar contraseña
renueva la actual y revoca las anteriores. Las sesiones no son lo mismo que
los dispositivos o pestañas del reproductor.

Administración permite invitaciones, rol, activación y eventos de seguridad,
con reautenticación para operaciones sensibles. No se puede desactivar al último
administrador activo. Reactivar una cuenta no revive sus sesiones. No incluye
borrado de cuentas ni MFA. El envío de correo necesita SMTP configurado.

## Importar historial interno

La utilidad importa JSON Lines, con `externalEventId`, `remoteTrackId` y
`occurredAt` por línea. Exige asociación explícita con usuario, fuente y proveedor;
es transaccional e idempotente. Con `DATABASE_URL` configurada de forma privada:

```bash
HIRMOS_HISTORY_USER_EMAIL=listener@example.test \
HIRMOS_HISTORY_SOURCE_ID=SOURCE_UUID \
HIRMOS_HISTORY_PROVIDER=example-export \
HIRMOS_HISTORY_FILE=/private/history.jsonl \
npm run history:import
```

Esto alimenta el historial de Hirmos; **no exporta ese historial a ListenBrainz**.
No inventes IDs de pista ni atribuyas un archivo a otra cuenta por coincidencia
de nombres. La fuente musical sigue siendo la autoridad de los IDs del catálogo.

## Imágenes de la fuente musical

Las siguientes utilidades trabajan con la caché de portadas de la fuente; no
sustituyen la revisión de identidad/fotos del enriquecimiento independiente.
Con API compilada y `DATABASE_URL`, `HIRMOS_CACHE_DIR` en el entorno:

```bash
npm run images:restore -- --source SOURCE_ID --cover COVER_ID --size 320 --preview /tmp/previous-image
npm run images:restore -- --source SOURCE_ID --cover COVER_ID --size 320 --apply --expected-current-hash SHA256_REVISADO
```

Primero inspecciona. Aplicar exige que la entrada siga siendo la revisada y que
el respaldo no haya vencido; el hash descartado queda bloqueado durante 30 días. Consume esa
versión anterior y no consulta ni modifica la fuente.

Para refrescar una imagen puntual de la fuente, añade `DATA_ENCRYPTION_KEY`:

```bash
npm run images:refresh-artist -- --artist ARTIST_ID --preview /tmp/artist-preview.jpg
npm run images:refresh-artist -- --artist ARTIST_ID --apply --expected-hash SHA256_REVISADO
```

No uses estas órdenes para rellenar a mano un hueco de identidad del modo
independiente. Revisa ese caso con las [herramientas de metadatos](metadata.md).
Para separar una imagen de audio FLAC/APE con CUE, utiliza la
[guía del divisor](../tools/cue-splitter/README.md); no forma parte del backend.
