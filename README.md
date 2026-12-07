# Hirmos

> Tu música, sin perder el hilo.

Hirmos es un reproductor web para servidores compatibles con OpenSubsonic.
Mantiene una cola y una sesión de reproducción por usuario para que otro
navegador pueda controlar el dispositivo activo o continuar la música mediante
**Reproducir aquí**.

La instancia en producción está disponible en
[hirmos.rji-services.org](https://hirmos.rji-services.org). El acceso requiere
una invitación.

## Funciones actuales

Estas funciones describen el código de esta revisión. La instancia publicada
puede usar una versión anterior; un push no implica despliegue automático.

- Interfaz Angular responsive con biblioteca, búsqueda y detalles de artistas y
  álbumes.
- API Fastify y coordinación en tiempo real mediante Socket.IO.
- Autenticación propia multiusuario con invitaciones y recuperación.
- Cola, posición, dispositivo activo y actividad guardados en PostgreSQL.
- Playlists personales privadas: crear, duplicar, editar, ordenar y añadir pistas
  o álbumes. Hasta 5.000 entradas, búsqueda y paginación; reproducir materializa
  una copia completa sin que las ediciones cambien la cola activa.
- Cola editable: solicitudes manuales prioritarias, reproducir a continuación,
  añadir al final, mover por arrastre o destino explícito, quitar apariciones,
  vaciar siguientes y guardar como playlist. Reemplazo confirmado y deshacer
  eliminaciones durante 30 segundos si la cola/reproducción no cambió.
- Descargas de originales y modo offline independiente, con biblioteca local,
  cola propia y reporte de escuchas al regresar explícitamente online.
- Gestión de cuentas y sesiones, renovación de acceso sin expulsar del modo
  local y estado administrativo de backups.
- Hábitos por artista, álbum y canción con períodos de 7 días, 30 días, 12
  meses o todo el historial disponible.
- Adaptador genérico de fuentes musicales, actualmente implementado para
  Navidrome/OpenSubsonic.
- Streaming con rangos, carátulas, metadatos enriquecidos y letras con proveedor
  público y fallback de la fuente musical.
- Canciones populares cacheadas como IDs del catálogo, con actualización
  durable, vacíos no destructivos y revalidación administrativa en segundo
  plano.

El enriquecimiento de géneros distingue los errores de Last.fm dentro de una
respuesta HTTP 200 y los documentos incompletos de una lista vacía válida. Ante
esos fallos conserva la evidencia histórica disponible y registra el rechazo sin
incluir mensajes del proveedor ni credenciales. Un resultado vacío tampoco borra
géneros previamente guardados ni renueva su fecha de validación: programa otra
comprobación a las 12 horas. Desactivar consultas de un proveedor conserva la
lectura de su evidencia histórica. Evidencia y caché se guardan en una transacción;
la publicación por artista relee los datos confirmados y rechaza respuestas de
revisiones anteriores. La migración aditiva `0026` es necesaria antes de ejecutar
esta versión. No deben coexistir escritores de géneros de versiones anteriores
durante su promoción. La renovación sigue siendo opcional y no bloquea biblioteca
o reproducción.

La regresión PostgreSQL de esta protección se ejecuta con `npm run test:metadata:pg`
tras `npm run build:api`. Requiere `HIRMOS_TEST_DATABASE_URL` apuntando a una base
local desechable llamada `hirmos_metadata_test`, con catálogo y evidencia histórica
copiados previamente. Cada ejecución crea y elimina solo su esquema de ensayo;
no consulta proveedores ni publica datos reales de prueba en el repositorio.

La capa experimental `apps/api/src/metadata/enrichment/` define evidencia tipada
para identidad, biografía, imagen, géneros, relacionados y populares. Incluye un
registro de proveedores y adaptadores OpenSubsonic, ListenBrainz, MusicBrainz y
Wikimedia. El arranque predeterminado conserva el modo anterior; la activación
independiente es explícita. Los lectores pueden inyectarse en una composición aislada.
OpenSubsonic consulta
una vez por lote y conserva la fuente y variante preferida; ListenBrainz exige
una identidad externa confirmada para la revisión actual, sin buscar por nombre.
Ambos distinguen vacío, fallo, ambigüedad y capacidad no disponible. El registro
limita el tiempo, respeta cancelación/Retry-After y suspende errores de acceso
hasta cambiar la revisión de configuración. El coordinador experimental usa
PostgreSQL como autoridad de suspensiones y trabajos entre ejecuciones y reinicios.

Los rankings conservan orden y métricas originales, marcando referencias repetidas
y créditos sin confirmar. No se suman conteos ni se da por válida una versión por
coincidir título/duración. Procedencia y condiciones de persistencia viajan con la
evidencia. Este módulo no sustituye proveedores mientras no se active. La publicación
experimental de populares se describe más abajo. Pruebas de adaptadores:
`npm test -w @hirmos/api -- test/metadata-enrichment.test.ts`.

El modo independiente se conecta al servidor con `HIRMOS_METADATA_MODE=independent`;
por defecto permanece `legacy`. Requiere migraciones hasta `0052`, PostgreSQL,
`HIRMOS_CACHE_DIR`, `MUSICBRAINZ_DATABASE_URL` con acceso de solo lectura a la copia
SQL de MusicBrainz y proveedores/orígenes previamente configurados. La credencial
se toma de `LISTENBRAINZ_TOKEN_FILE`, un archivo privado fuera del repositorio y
con acceso restringido. Activar el runtime no configura fuentes ni aprueba identidades.
El barrido horario y el final de sincronización usan el coordinador nuevo. El botón
**Revalidar populares** mantiene su endpoint y fuerza solo esa capacidad. Sus
solicitudes son durables, sobreviven a reinicios y a un clic durante otra consulta,
y respetan las esperas del proveedor. El control despierta al worker después de
guardar la solicitud, sin esperar al barrido horario. Se desactivan los escritores antiguos de
fichas/géneros/populares; la precarga de carátulas conserva álbumes/pistas y excluye
imágenes de artistas. Los ensayos pueden limitar también encolado y reclamación
a un conjunto explícito de artistas sin activar el resto del catálogo.

La plantilla PM2 admite estas variables. Los reportes son opcionales y no se envían
sin `HIRMOS_METADATA_REPORT_FILE` configurado. Un arranque desde cero de metadatos
debe conservar cuentas, actividad, listas, letras y decisiones manuales: no equivale
a reemplazar la base de la aplicación. La política vigente de Populares selecciona
una copia compatible por canción, con la posición y cifra de ListenBrainz, sin
asignar una identidad exacta al archivo por esa selección. La evidencia de la edición
y disco locales evita usar una copia en directo con el ranking de estudio.

Una ficha completa a partir de datos históricos no demuestra renovación. Las pruebas
de adquisición desde cero deben excluir el enriquecimiento previo de los artistas
elegidos en una base aislada, conservando biblioteca, uniones y un respaldo. Actualmente
MusicBrainz aporta géneros nuevos, combinados con los del catálogo. Wikimedia aporta
resúmenes biográficos en inglés y fotos con autor y
licencia comprobables. Exige un identificador Wikidata revisado, sin búsqueda por
nombre; valida la identidad del artículo y conserva el enlace a su revisión.
Las fotos usan el archivo o miniatura declarados por Commons, con límites de bytes
y dimensiones, HTTPS, hosts exactos y DNS público fijado al socket. No se aceptan
redirecciones ni HTML del proveedor en la interfaz.

ListenBrainz aporta relaciones por identidades externas revisadas y rankings de
escuchas. Sus datos públicos se declaran CC0 conforme a la documentación de MetaBrainz;
la configuración debe autorizar también ese origen. No implica autorización para
persistir datos de otros servicios. Los rankings todavía necesitan correspondencias
verificadas con las grabaciones locales: recibirlos no equivale a publicarlos.
El piloto ya reconstruye biografía, foto, géneros y algunas relaciones sin reutilizar
el enriquecimiento histórico, pero no demuestra cobertura de toda una biblioteca.
Pruebas de adquisición Wikimedia/relacionados:
`npm test -w @hirmos/api -- test/wikimedia-enrichment.test.ts`.

La migración aditiva experimental `0027` y `EnrichmentRepository` separan contexto,
configuración, evidencia positiva, último intento y selección. Conservan los datos
útiles ante errores/vacíos, rechazan resultados tardíos y guardan suspensiones de
acceso/Retry-After entre reinicios. El origen debe estar autorizado por configuración
y por la evidencia; desconocido o pendiente de revisión no habilita persistencia.
Desactivar consultas conserva el histórico. La primera selección implementada es
biografía: inglés único, texto/atribución atómicos y versión anterior restaurable
por 30 días. Restaurar pausa la publicación hasta reanudación explícita. El lector
solo muestra inglés identificado por el proveedor; no adivina el idioma de textos
heredados. Esos datos se conservan internamente. Sin inglés disponible puede usar una traducción automática autorizada; errores o
vacíos conservan la última selección inglesa válida.

`biography-policy.ts` centraliza adquisición, selección y lectura. El original inglés tiene prioridad sobre cualquier traducción; el inglés no
garantiza veracidad editorial.
La tabla `0035` conserva el historial de las excepciones anteriores, que ya no
intervienen en el refresco. El contexto de caché y revisión de composición cambian
con la política. Prueba: `npm run test:biography-language:pg`, con
`HIRMOS_TEST_DATABASE_URL` y `HIRMOS_BIOGRAPHY_FIXTURE` apuntando a un fixture privado
de catálogo y respuestas reales archivadas. Usa un esquema desechable sin red.

Esta persistencia está probada en esquemas desechables y en una composición aislada
de revisión; **no se activa en el arranque normal**. La confirmación automática usa el publicador separado descrito debajo. Pruebas:
`npm run test:enrichment:pg`, después de compilar la API y con la misma variable/base
local de pruebas descrita arriba. Usa catálogo real previamente copiado; no accede
a servicios externos y elimina su propio esquema al terminar.

El descubrimiento experimental usa `MusicBrainzSqlIdentityProvider`, detrás del
contrato de proveedores y con publicador de dominio separado. `artist-catalog-v4`
consulta la copia local de MusicBrainz: nombres/alias y créditos explícitos del
mismo nombre y canción. Un crédito descubre un candidato; no crea un alias global.
La comparación usa el catálogo completo de la unión, sin mínimo de pistas y sin
votar por cantidad de copias. Una pista discriminante puede bastar. Si un homónimo
tiene la misma base de título, esa pista no decide, aunque difieran versión o
duración. Discriminantes de identidades distintas requieren revisión. La vía de
nombre principal/alias artístico único exige el conjunto completo de candidatos.
No fusiona pistas, no adjudica grabaciones para Populares ni une artistas por nombre.

Identidad y enlaces MusicBrainz se leen **solo por SQL**, en una transacción
`REPEATABLE READ READ ONLY` por artista. Sin base, perfil o índices válidos queda
un fallo técnico; no se usa HTTP como alternativa. Perfil `mb-sql-v1`, esquema,
secuencia, funciones, índices y colación se verifican antes de consultar. Una sola
evaluación concurrente, 45 s totales, páginas de 1.000 filas, lotes de 256 créditos
y presupuestos de filas/evidencia evitan una comparación parcial publicada como
completa. Los enlaces se capturan en ese mismo snapshot y se publican con MBID y
revisión de identidad; Wikimedia obtiene/valida contenido después de cerrar SQL.
Las rutas web resueltas de MusicBrainz quedan retiradas de la composición activa.

`0043` añade revisiones de entrada por artista/unión y guarda relaciones locales.
La identidad se reevalúa por cambios de entradas, política, snapshot/perfil o
petición administrativa explícita, sin renovación semántica cada siete días.
El barrido de disponibilidad de 60 s no vuelve a consultar artistas sin cambios.
Fallos recuperables tienen hasta cinco intentos con backoff/jitter; reparar la
base puede reactivar fallos técnicos. Una pausa del operador nunca se revoca así.
Los intentos fallidos se cuentan aparte de las continuaciones sanas y los claims.
Las pruebas automáticas se invalidan al cambiar sus entradas; decisiones manuales
conservan autoridad. Resultados tardíos no publican metadata ni reportes.

`0044` conserva casos y pases de revisión: nuevos, modificados, resueltos,
reabiertos o sin cambios. Fallos técnicos se separan de ambigüedades de datos.
La CLI administrativa exporta JSON o texto; el reproductor no cambia. Los avisos
SMTP/Telegram son opcionales y deshabilitados sin configuración privada explícita.
Cada entrega tiene intención durable, lease y reintentos acotados; una respuesta
perdida después del envío queda incierta, sin prometer exactamente una entrega.

`0045` registra suspensiones automáticas y mantiene su auditoría. Una comparación
completa que ya no sostiene una identidad la suspende; errores técnicos no lo
hacen. Un MBID diferente requiere revisión durable del operador y no se acepta
silenciosamente en la siguiente pasada. Una confirmación nueva del mismo ID
puede renovar la autoridad, conservando la prueba anterior. Las decisiones
manuales siguen protegidas. Los pases bloqueados terminan como parciales con
su causa y pueden retomarse sin producir informes idénticos en cada barrido.
Las sugerencias por palabras en común aparecen solo en el reporte, sin intervenir
en la decisión. Los créditos conservan posición y contexto de edición.

Configuración, permisos, perfil SQL, pruebas y reportes:
`tools/musicbrainz-sql/README.md`. Las migraciones anteriores y adaptadores HTTP
históricos se conservan para auditoría/regresión, pero no son un fallback de identidad.
El límite HTTP compartido de 1,5 s permanece para los adaptadores históricos;
identidad, relaciones y géneros del modo independiente se leen por SQL local.

Corrección de identidad por operador: `0041` guarda un recibo idempotente y la
operación revoca vínculos dependientes cuando cambia el MBID. Las revisiones de
contexto impiden publicar una respuesta tardía del artista anterior. La CLI local
requiere `DATABASE_URL` ya configurada para una base de Hirmos; no expone HTTP:

```sh
node scripts/review-artist-identity.mjs --source SOURCE_UUID --artist ARTIST_ID --policy POLICY_REVISION
node scripts/review-artist-identity.mjs --review /private/artist-review.json
node scripts/review-artist-identity.mjs --review /private/artist-review.json --apply
```

La primera orden inspecciona vínculos, contexto y búsquedas; la segunda solo muestra
la revisión propuesta. El JSON sigue `ArtistIdentityReview`: UUID de solicitud,
fuente/artista, revisión de política, revisiones esperadas de objetivo/identidad/
vínculo, referencia MusicBrainz de tipo artista, acción `confirm` o `revoke`,
revisor `operator:<nombre>`, motivo y hashes de evidencia examinada. Confirmar exige
evidencia, con `localTrackIds: []` si no usa pistas. Los hashes identifican archivos
revisados, no prueban por sí solos que una identidad sea correcta. Repetir el mismo
UUID/JSON reconoce el resultado anterior; un contexto cambiado exige inspección
y una nueva revisión. No crear IDs de ejemplo ni adjudicaciones para rellenar vacíos.

La planificación interna mantiene ejecutores separados por servicio y leases
durables, sin pausas artificiales después de tareas sanas. Consultas SQL y HTTP
mantienen controles independientes. La identidad SQL no tiene un corte global
de 45 segundos: renueva el lease y el intento mientras progresa. Las consultas,
conexiones, bloqueos e inactividad conservan sus controles separados; perder la
reserva cancela el trabajo y rechaza su publicación. Una revisión de implementación
despierta decisiones SQL estacionadas sin cambiar la versión física del snapshot.
El actualizador del dataset MusicBrainz
se diseña por separado: esta entrega no instala renovación diaria.

Las migraciones `0046`/`0047` permiten unir artistas activos de la misma fuente
por espacios, mayúsculas y diacríticos latinos/griegos. Conservan signos, artículos
y las marcas que distinguen letras de otros alfabetos. La unión solo afecta a
artistas: no cambia IDs de pistas/álbumes ni confirma un MBID.

Cada grupo muestra un representante activo: primero respeta una preferencia
manual; en grupos automáticos prioriza espacios correctos, diacríticos, uso de
minúsculas y, para desempatar, ID estable. Si desaparece una variante, la ficha
resuelve al miembro activo. Si desaparecen todas, deja de publicarse.

Una confirmación manual mantiene su recibo y su artista de origen, independiente
del representante. La extensión automática conserva esa autoridad y las
selecciones de foto/biografía con sus bytes, fechas y procedencia originales.
No conserva automáticamente selecciones de populares/géneros dependientes del
repertorio. Una revocación o corrección posterior prevalece también al deshacer.
Conflictos entre decisiones manuales requieren revisión; una unión manual sigue
necesitando reevaluación de identidad.

Las pausas son durables por fuente, proveedor y miembros: bloquean encolado,
reclamación, renovación y publicación; sobreviven a cambios de representante y
separaciones. La reanudación es explícita. Rechazar o deshacer una unión impide
que otro productor vuelva a proponerla a través de una variante del grupo.
Las propuestas actuales del informe llevan fecha separada del pase histórico.

Si una variante de una unión automática cambia a un nombre que ya no equivale
al de sus compañeros, el informe añade `unionReviews` con el motivo
`normalized_name_changed`, los miembros y el recibo de auditoría. Es una revisión
de una unión existente, distinta de una propuesta para unir artistas. No separa
miembros automáticamente ni declara resuelto el caso solo porque la búsqueda
externa confirme un MBID. Una corrección del nombre, una unión manual explícita
o deshacer el recibo resuelve el aviso; los alias de una unión manual previa no
tienen que parecerse entre sí.

Herramientas administrativas, con `DATABASE_URL`, `HIRMOS_SOURCE_ID` y
`HIRMOS_REVIEWER` en el entorno privado del operador:

```sh
node scripts/review-artist-unions.mjs list
node scripts/review-artist-unions.mjs undo AUDIT_UUID
node scripts/review-artist-unions.mjs reject LEFT_ARTIST_ID RIGHT_ARTIST_ID
node scripts/review-artist-unions.mjs pause ARTIST_ID PROVIDER
node scripts/review-artist-unions.mjs resume ARTIST_ID PROVIDER
```

`catalog:link-artists` también requiere `HIRMOS_REVIEWER`; guarda una auditoría
reversible bajo el bloqueo de catálogo. Deshacer verifica los miembros y el nombre
capturados: las extensiones sucesivas se revierten en orden. No restaura una
confirmación revocada ni simula una nueva revisión humana.

La reconciliación compara una huella del catálogo y decisiones antes de tomar el
bloqueo exclusivo; recalcula candidatos solo si cambia. Las sugerencias por signos,
artículos y erratas siguen siendo manuales. Las consultas de listado materializan
la navegación una vez por operación, evitando recalcularla por tarjeta.

Las escrituras consultan la pertenencia indexada, sin recalcular la navegación
completa por artista. Los disparadores por sentencia revisan la actividad de las
confirmaciones manuales solo en los grupos afectados, incluidos el grupo anterior
y el nuevo al mover un miembro. Los cambios de fechas o las escrituras sin cambios
no recorren todas las confirmaciones. Esta optimización mantiene las reglas de
pausa, desaparición/regreso y prioridad de decisiones manuales.

La recuperación de configuración vuelve a agendar fallos técnicos aunque el
snapshot no cambie, conservando las pausas del operador y los bloqueos de acceso.
Cada ejecución de identidad pertenece a un pase; los informes cerrados no se
reescriben. Géneros espera a una identidad del mismo snapshot sin consumir
reintentos y despierta cuando esa identidad se actualiza.

Pruebas: `npm test -w @hirmos/api`; tras compilar, `test:musicbrainz-sql`,
`test:sql-identity-coordination` y `node scripts/test-identity-discovery.mjs` usan bases desechables
exclusivas según la guía SQL. Los ensayos reales de cobertura son independientes
de esas pruebas de transporte/concurrencia. Resolver una identidad no garantiza
que haya imagen, biografía o ranking disponibles.

Una validación desde cero separa dos fases: primero identidad SQL y después los
proveedores que dependen de ella. Deshabilitar proveedores no borra sus datos
anteriores: el ensayo debe usar una copia respaldada, limpiar las proyecciones de
metadata y comprobar el lector publicado. Conserva catálogo, cuentas, decisiones
manuales, uniones, pausas y auditoría. La activación posterior requiere revisar
la reserva y una muestra adicional, además de planificar explícitamente los
proveedores reactivados antes de arrancar sus workers.

Las sugerencias de diagnóstico normalizan una descripción vacía a `null`; ese
texto opcional no invalida la evaluación del artista ni cuenta como evidencia.
Los rechazos de esquema registran capacidad y rutas de campos, sin los valores
rechazados, para distinguir un defecto de integración de la ausencia de datos.

Regresiones adicionales en PostgreSQL desechable: `test-metadata-final-corrections.mjs`,
`test-normalized-artist-unions.mjs`, `test-artist-group-continuity.mjs`,
`test-artist-group-upgrade.mjs`, `test-artist-group-writecost.mjs`,
`test-renewable-sql-coordination.mjs` y
`test-metadata-review-corrections.mjs`, bajo `scripts/`. La prueba de renovación
dura unos 56 segundos y comprueba exclusión, vencimiento y renovación de intentos.
La prueba de escrituras cubre altas de 500/2.000 artistas, bajas, confirmaciones
manuales, cambios de pertenencia y pausas masivas. Usa únicamente la base
desechable `hirmos_crossreview` en loopback, puerto 55447 (también admite 55448
mediante `HIRMOS_WRITE_TEST_URL`), y elimina su esquema al terminar.

La migración experimental `0028` y `EnrichmentCoordinator` derivan el contexto de
las uniones confirmadas y detectan cambios de catálogo desde los escritores SQL
existentes. La generación de catálogo y la identidad tienen revisiones separadas:
un cambio ajeno invalida una consulta en curso, sin convertir al artista en otra
identidad. Un refresco de fechas sin cambio de contenido no invalida evidencia.
Los bloqueos solo cubren transacciones SQL cortas, nunca consultas a proveedores.
Las escrituras de catálogo se serializan; actualmente se admite una fuente activa.
`TRUNCATE` de esas tablas se rechaza: el mantenimiento debe usar borrado transaccional
para conservar la revisión. Esta migración requiere evaluar el coste de un escaneo
completo antes de activarla fuera del laboratorio.

Los trabajos reutilizan `background_jobs` con un tipo separado, propietario nuevo
por ejecución, recuperación de concesiones vencidas y Retry-After durable. Evidencia,
selección y finalización del trabajo se confirman juntas. `EnrichmentWorker` programa
el barrido horario y procesa sin solaparse; al detenerse cancela y espera el trabajo
en curso. No arranca al importar el módulo. Antes de activarlo deben sustituirse los
escritores anteriores por capacidad y configurar el descubrimiento automático o
preparar vínculos externos revisados en ese entorno.
Las uniones nuevas siguen siendo explícitas; no hay detección automática de alias.
Pruebas: `npm run test:enrichment-coordination:pg` usa la misma base desechable y
catálogo real; `npm test -w @hirmos/api -- test/enrichment-worker.test.ts` valida
el ciclo de arranque/parada. Ninguna de estas pruebas consulta proveedores externos.

La migración experimental `0029` y `ArtistIdentityRepository` registran vínculos
externos revisados por namespace, con motivo, responsable, evidencia identificada por
hash e historial. La operación administrativa interna usa revisiones e idempotencia;
no existe una ruta pública que permita confirmar una identidad enviada por el cliente.
El contexto del coordinador carga esas confirmaciones para los adaptadores. No toma
una sugerencia del proveedor o el MBID crudo del catálogo como aprobación; aplica
la política de búsqueda del publicador de dominio.
La misma referencia externa no puede fusionar silenciosamente artistas locales distintos.

El adaptador optativo `MusicBrainzSqlIdentityProvider` descubre candidatos y entrega
evidencia al publicador de identidades. Se aplica `artist-catalog-v4`, descrita
arriba: selección por nombre completo o corroboración local, sin mínimo de pistas. Wikidata requiere ID
recíproco. Los casos incompletos/ambiguos quedan pendientes y las decisiones
manuales no se sobrescriben. Reutiliza PostgreSQL, historial y jobs; habilitación
por proveedor explícita, sin arranque al importar. La revisión global sigue
protegiendo las consultas en curso.

Cambios de identidad, miembros o preferencia dejan el vínculo pendiente de revisión;
volver al valor anterior no lo reactiva. Cambiar fechas de observación o actualizar
la biografía no exige nueva confirmación. Ampliar evidencia o añadir una referencia
compatible conserva valores y fechas de éxito; revocar o reemplazar la identidad
invalida consultas anteriores. Confirmar un artista no confirma versiones de pistas
ni concede permiso de persistencia a los proveedores. Pruebas: `npm run test:artist-identities:pg`,
con la base desechable y `HIRMOS_IDENTITY_FIXTURE` apuntando a un archivo privado
de identidades revisadas y respuestas guardadas. No incluye datos privados en Git
ni modifica el catálogo original. Los lectores pueden inyectarse en el entorno de desarrollo; el arranque normal no activa los publicadores nuevos.

La migración experimental `0030` reutiliza la proyección existente de populares.
El resolver acepta referencias locales válidas o identificadores de grabación con
identidad, crédito, título y duración corroborados. Examina todos los miembros de
las uniones confirmadas. La vía exacta conserva sus pruebas de grabación; la selección por canción descrita
abajo admite correspondencia sin asignar un MBID al archivo. Referencias repetidas
contradictorias requieren revisión y nunca se suman métricas. No confirma equivalencias entre artistas por colaboraciones.

Las uniones son de artistas. Cada pista conserva su ID y su álbum, incluidos los
recopilatorios; una referencia externa compartida no fusiona pistas. La selección
Populares puede elegir una aparición sin cambiar el catálogo ni otros datos del
usuario. Los ensayos con pocos artistas deben incluir
toda su discografía local y registrar también los casos sin correspondencia.

La migración experimental `0032` registra correspondencias revisadas sin cambiar
el catálogo de la fuente. Cada prueba queda ligada a la identidad artística y a
una huella de los datos locales; revocar la prueba o modificar esos datos invalida
su uso. El publicador puede aprovechar entradas confirmadas de un ranking parcial,
siempre que no pierda populares previos válidos por correspondencias irresueltas.

La composición SQL incorpora una etapa automática antes de consultar Populares:
`artist-recording-consensus-v6` busca todas las pistas locales en el repertorio
acreditado del artista, sin limitar la búsqueda al álbum, recopilatorio, single,
disco o posición. Una sola pista también se evalúa. Título/versiones, créditos y
duración tienen que respaldar un único ID de grabación, o alternativas con un
ISRC común a todas y sin evidencia de obras contradictorias. Las ambigüedades de identidad quedan
explícitas y el ranking no las convierte en un MBID confirmado del archivo. Una edición externa puede aportar datos
de esa grabación aunque no exista localmente. Si se corrobora la edición propia,
sus pistas y duraciones prevalecen sobre las de otros discos. Una pista de un
álbum en directo no necesita repetir «live» en su título. Homónimos de álbum,
ediciones mixtas o datos contradictorios quedan desconocidos y no añaden un veto.
La clasificación usa relaciones SQL, no palabras dentro de nombres como «Alive».
Las etiquetas estructuradas de álbum como `Album (CD4 - Live in London)` se
contrastan con el álbum base, número y título del disco en MusicBrainz, además
de título, posición y duración de la pista. El nombre del concierto no se borra
para conseguir una coincidencia. Si el tag del archivo dice otro disco, la
evidencia unánime queda como `version_only/disc_number_conflict`: impide elegir
una interpretación incompatible en Populares, pero no asigna un MBID ni cambia
etiquetas. Una selección por canción sí puede usar el directo documentado con
su propia posición y cifra. Los vínculos automáticos anteriores se reevalúan;
las decisiones manuales permanecen. Los discos sin evidencia suficiente siguen
sin clasificarse por el nombre solamente.
`0048` conserva documento SQL,
snapshot, política y hash; los recibos distinguen automatismo de revisión humana.
Las decisiones manuales prevalecen. Aplicación atómica con reserva renovable y
validación de catálogo, sin modificar pistas ni sus IDs. Pruebas en
`apps/api/test/recording-correspondence-policy.test.ts`; el ensayo PostgreSQL
requiere una copia aislada y nunca debe apuntar a producción.

La limpieza adicional de títulos solo sirve para buscar: número de pista corroborado,
prefijo del artista, anotaciones de edición delimitadas, transliteración alemana e
invitados acreditados. No edita etiquetas ni corrige erratas por semejanza. El cálculo
se hace fuera de la transacción SQL y su selección de evidencia no depende del orden
de claves JSON. `0051` conserva las alternativas ISRC en la misma revisión: su
revocación invalida todas, sin fusionar pistas ni sumar popularidad.

La selección `popular-library-song-v4` recorre primero el ranking y busca cada canción
entre todas las pistas del artista confirmado, sin exigir el mismo álbum ni una
identidad de máster única. Compara título, versión, crédito y duración; no sustituye
un directo, remix o demo por la versión de estudio ni inventa duraciones. Conserva
posición y cifra de la entrada elegida y una copia local estable. Esta selección
no escribe correspondencias de grabación ni fusiona archivos. Su prueba separada
conserva candidato, huella local, revisión artística y documento SQL; la lectura
invalida cambios, revocaciones y evidencia perdida. Las etiquetas «ft.», «feat.» y
«featuring» se limpian solo si todos los invitados están acreditados. Los nombres
de esos créditos se obtienen por ID exacto de la misma instantánea SQL.

Las versiones explícitas en comentarios largos también deben corroborarse:
directos con fecha/lugar, idioma, remix, demo, regrabación, instrumental y karaoke.
Una edición SQL de esa grabación puede corroborar su álbum local; no se exige
igualdad de álbum para las canciones ordinarias. La selección añade hasta 1 s por
duraciones locales en segundos enteros, sin cambiar la tolerancia de identidad
exacta. Plega diacríticos y limpia solo notas neutras de banda sonora. Una cita
parcial junto a la obra completa no equivale a un popurrí; los medleys explícitos
siguen excluidos. Cada selección guarda y revalida también su prueba de versión.
Una reselección explícita puede reutilizar el ranking vigente de la misma identidad
y configuración; no renueva su fecha ni su caducidad y conserva las guardas de
publicación.

La versión local se comprueba en ambos caminos, incluso ante vínculos exactos
anteriores. Los títulos de edición ligados a la grabación del ranking permiten
recuperar variantes documentadas sin borrar calificadores globalmente. Entre
copias compatibles se prefiere evidencia específica de edición local, luego la
copia anterior y un desempate estable. No exige el álbum original ni un disco
completo. Un directo documentado en otra edición del mismo grupo puede aportar
evidencia de versión aunque el comentario de la grabación esté vacío; no asigna
por ello una identidad exacta al archivo. Las lecturas y restauraciones contrastan también la evidencia actual:
una prueba antigua no puede ocultar una contradicción posterior. Las pruebas
focales están en `apps/api/test/local-edition-evidence.test.ts`.

`0050` registra diagnósticos de validación sin guardar cuerpos en telemetría.
`0052` coordina el HTTP de ListenBrainz API y Labs entre procesos mediante PostgreSQL:
al menos 1,5 s entre llamadas, incluidos reintentos. Los límites anunciados por
`Retry-After` y `X-RateLimit-*` pueden aumentar la espera. La cola interna no sustituye
este control y la búsqueda SQL local no espera por él.
ListenBrainz Populares admite una sola recomprobación diferida de 15–30 minutos
para JSON/esquema inválido; la marca sobrevive reinicios. Los demás fallos no reciben
esta excepción. Relacionados distingue JSON, esquema, referencia y orden en su diagnóstico. Una redirección de biografía hacia otra entidad o una imagen sin
formato admitido quedan como no resueltas, conservan los positivos anteriores y se
revisan a 30 días. Las miniaturas se validan por su propio formato y por sus bytes.

La migración experimental `0033` amplía esas revisiones con una referencia genérica
de canción, evidencia de pertenencia al álbum original y etiqueta de versión.
Populares muestra una sola aparición mediante obra acreditada o una clave de
selección por título dentro del artista; esta última no declara identidad de obra. Elige la grabación
disponible mejor situada y conserva su cifra, sin sumar versiones. Entre copias
mantiene la anterior válida, luego prioriza el álbum original documentado y por
último un ID estable. El límite de 50 se aplica después de agrupar; la cola contiene
exactamente la selección visible. Una etiqueta opcional identifica versiones sin
alterar el título del catálogo. No cambia favoritos, actividad, playlists ni descargas.
Revocar la prueba o cambiar identidad/huella invalida su uso; añadir evidencia
compatible a una confirmación ininterrumpida conserva la selección previa.
El adaptador ListenBrainz conserva la mejor posición y su propio conteo cuando
varias filas redirigidas tienen el mismo ID y metadatos idénticos. Registra las
posiciones y cifras originales como auditoría; no suma escuchas ni usuarios.
Referencias contradictorias y relaciones de canción ambiguas siguen pendientes.
La migración `0034` permite corroborar duración con la edición revisada, en lugar
de rechazarla por la duración genérica de la grabación. Exige release/hash,
disco/posición local y duración compatibles, además de identidad, huella y revisión.
No amplía tolerancias ni convierte un ID sin evidencia en una correspondencia.

`PopularRepository` conserva IDs, posiciones, contexto y atribución, con publicación
atómica y reversión durante 30 días que pausa futuras sustituciones. Vacíos, errores,
evidencia vencida y rankings sin pistas disponibles conservan la selección anterior.
Una reducción por debajo del 25 % de una lista de al menos diez pistas exige dos
observaciones distintas con el mismo contexto. Una repetición de la publicación no
cuenta como segunda consulta. El coordinador solo activa este publicador mediante
`popularProviderOrder`; debe retirarse el escritor anterior antes de activarlo.
El orden de proveedores de populares es independiente del de biografías.

Pruebas: `npm run test:popular-enrichment:pg`, tras compilar la API, con la misma base
local desechable y `HIRMOS_POPULAR_FIXTURE` apuntando a respuestas privadas archivadas,
identidades revisadas y tamaños esperados del corpus. Usa datos reales y fallos/políticas
controlados, sin red. Los datos históricos no se convierten en evidencia recién validada.
Ni este ensayo ni una identidad confirmada autorizan la persistencia de un proveedor;
la política de origen sigue siendo una comprobación independiente.

`RelatedRepository` publica hasta 50 artistas relacionados que ya existen en la
biblioteca. Resuelve IDs locales y vínculos externos revisados, aplica las uniones
confirmadas y descarta autorreferencias, duplicados y coincidencias solo por nombre.
No crea artistas por una recomendación. Un vínculo revocado o un artista retirado
dejan de ser navegables, conservando evidencia. La opción `relatedProviderOrder`
habilita la publicación en el coordinador, con respaldo, CAS y pausa al restaurar.

`GenreRepository` conserva la evidencia histórica, incluso de proveedores cuyas
consultas se apagaron. Combina los álbumes de los miembros confirmados y evita
contar dos veces el mismo proveedor/género. Los pesos externos se calibran mediante
`genreRules`, sin marcas fijas en el resolver. Solo los géneros presentes en álbumes
locales vigentes son enlaces; los demás son contexto. Publica selección, atribución
y `resolved_entity_tags` en una transacción. Una identidad corregida no hereda
etiquetas externas de la identidad anterior. La restauración también restaura la
proyección y pausa nuevas sustituciones.

El adaptador MusicBrainz del modo independiente lee géneros por SQL local,
con MBID confirmado y la misma generación usada para la identidad. Cruza
`artist_tag`/`tag` con la lista `genre`: una etiqueta libre no es necesariamente
un género. Conserva votos positivos y atribución, y distingue ausencia de un
fallo técnico o cambio de snapshot. No hay fallback HTTP. La PWA presenta
atribución por campo; Android sigue pendiente.

Pruebas: `npm run test:related-enrichment:pg` y `npm run test:genre-enrichment:pg`,
tras compilar la API. Usan la base local desechable descrita arriba y
`HIRMOS_RELATED_FIXTURE`, un archivo privado de catálogo/respuestas archivadas e
identidades revisadas; no hacen peticiones externas. Conservan las tablas de
evidencia legadas y prueban fallos, concurrencia y reversión. Los CHECK de las
tablas antiguas siguen presentes hasta retirar sus escritores; los proveedores
nuevos usan el registro extensible. Estos publicadores siguen siendo optativos; los lectores ya pueden usarse desde la PWA dev. Android no cambia.

Las imágenes de artista tienen publicación experimental en `ArtistImageRepository`
y migración `0031`. Una referencia opaca por fuente/artista conserva su identidad al
cambiar de proveedor. Se reutilizan objetos SHA-256, validación de `ImageCacheService`,
CAS y limpieza existentes. Una sola copia de los bytes originales, sin conversión,
sirve los tamaños de presentación; la variante interna `640` no promete resolución.
Adoptar una foto histórica no copia el archivo ni inventa una fecha de validación.

La descarga y decodificación ocurren antes de publicar. Referencia de caché,
selección, procedencia y trabajo se confirman juntos. Una imagen inválida, un
placeholder conocido, una respuesta tardía o un error conservan la selección.
Restaurar recupera también su atribución; la reversión manual pausa futuras
publicaciones y rechaza el hash sustituido durante 30 días. La foto canónica de
un artista activo y su respaldo vigente están protegidos de la expulsión por cuota.
Corregir una identidad y después revertirla no reactiva una selección invalidada
por ese cambio observado: necesita evidencia nueva. El histórico no se borra.

El transporte externo requiere HTTPS y hosts exactos configurados en servidor,
sin credenciales ni redirecciones. Verifica DNS y fija una dirección pública en el
socket, con límites de tiempo y tamaño; rechaza direcciones privadas/reservadas.
Este transporte solo admite IPv4 por ahora. Las imágenes de la fuente musical
siguen usando el adaptador autorizado. El namespace interno nunca se envía a él.
El lector nuevo es local; no pasa por la renovación automática antigua, que no
coordina la atribución. `PublishedArtistReader` y la ruta autenticada `/api/library/artists/:reference/image`
lo conectan a la PWA cuando se inyecta el lector en `MusicSourceService`. La URL
usa la referencia de artista de Hirmos y resuelve internamente el UUID de la foto.
Devuelve un ETag privado ligado a la cuenta; un 404 local y un fallo de lectura
son resultados distintos y no se cachean como una imagen válida.

La ficha combina el catálogo y selecciones compatibles sin llamadas a proveedores.
Los accesos de una unión confirmada conservan todos sus álbumes y pistas. Una
selección invalidada no puede reaparecer mediante el histórico. Los créditos por
campo incluyen nombre, URL, licencia e indicación de información conservada;
la actualización asíncrona de géneros actualiza también sus créditos.

El arranque normal sigue usando el flujo previo. Para probar los lectores se debe
componer un proceso exclusivo, con su propia base migrada y sin los workers de
enriquecimiento anteriores. La inyección del lector rechaza sus warmers legados.
La prueba `npm run test:published-artists:pg` usa `HIRMOS_TEST_DATABASE_URL`,
`HIRMOS_RELATED_FIXTURE` y `HIRMOS_IMAGE_BASE` sobre el mismo laboratorio desechable:
recorre el catálogo real, verifica autenticación/ETag/uniones y no consulta proveedores.
Preservar datos históricos no acredita renovación ni habilita un proveedor nuevo.
La migración `0031` debe aplicarse antes de arrancar esta versión de caché.

Prueba: `npm run test:artist-images:pg`, tras compilar la API, con la misma base
local desechable y `HIRMOS_RELATED_FIXTURE`. Requiere `HIRMOS_IMAGE_BASE` para leer
los objetos reales, `HIRMOS_IMAGE_TEST_ROOT` como carpeta temporal vacía cuyo nombre
empiece por `hirmos-image-test-`, y `HIRMOS_IMAGE_CANDIDATE` con otra imagen real del
mismo artista de la unión evaluada. Solo escribe en esa carpeta y su esquema
temporal. La política del ensayo es controlada; no autoriza proveedores ni certifica
cobertura. El comando limita el heap de Node a 384 MiB; las comprobaciones evitan
incluir streams o bytes completos en mensajes de error. Las regresiones anteriores
`test:images:pg` y `test:cache:pg` admiten también `hirmos_metadata_test` y siguen
aisladas en esquemas propios.

La búsqueda de letras mantiene el orden AMLL → LRCLIB → OpenSubsonic.
LRCLIB intenta los metadatos originales, una limpieza conservadora de etiquetas
editoriales del álbum y finalmente búsqueda por artista/título. Valida identidad,
versión y duración; no elige a ciegas entre letras contradictorias. Las consultas
comparten un presupuesto de 6,5 segundos y un solo reintento adicional. Una caída
no se guarda como ausencia ni elimina letras válidas. Cambiar la estrategia de
búsqueda invalida únicamente los resultados negativos antiguos, no las letras
descargadas ni sus ajustes personales.

## Estructura

```text
apps/web            Aplicación Angular
apps/api            API Fastify y Socket.IO
packages/contracts  Contratos compartidos
packages/domain     Reglas puras del dominio
database/migrations Migraciones PostgreSQL
scripts             Utilidades de desarrollo y pruebas
tools/cue-splitter  Divisor manual y seguro de imágenes FLAC/APE con CUE
```

## Desarrollo local

Requiere Node.js 24 y Docker.

```bash
docker compose -f compose.dev.yml up -d --wait
npm install
npm run build
DATABASE_URL=postgres://hirmos_app:hirmos-dev-only@127.0.0.1:55432/hirmos npm run db:migrate
```

Copia `.env.example` y genera una clave `DATA_ENCRYPTION_KEY` base64url de 32
bytes. El administrador inicial se crea mediante `npm run auth:bootstrap-admin`;
la contraseña se suministra por entrada estándar y nunca se guarda en el
repositorio.

Para trabajar en desarrollo:

```bash
npm run dev:api
npm run dev:web
```

## Verificación

```bash
npm run build
npm run typecheck
npm test
npm run test:e2e
```

`npm run test:backup` prueba validación de manifiestos, conexión, retención y
protección de archivos ajenos. `npm run test:cache:pg` verifica referencias,
gracia y concurrencia contra la base local desechable descrita abajo; requiere
`npm run build:api`. `npm run test:backup:pg` usa esa misma conexión para crear
y eliminar **dos bases sintéticas adicionales**, con prefijos `hirmos_backup_test_`
y `hirmos_restore_test_`:
requiere CREATEDB, `pg_dump`/`pg_restore` y `/dev/shm` montado. Es una restauración
real aislada, no un backup de la base de trabajo. No apuntar estos tests a producción.

## Base de descargas (experimental)

La API autenticada `GET /api/music/tracks/:reference/download` obtiene el
original a través de `MusicSourceAdapter` y la operación pública
[download de OpenSubsonic](https://opensubsonic.netlify.app/docs/endpoints/download/).
No usa el hilo de reproducción, no registra escuchas y no conserva audio en el
servidor. La sección **Descargas** permite guardar originales de pistas,
álbumes, playlists y Favoritos, ver progreso/espacio, verificar archivos y borrarlos con
confirmación. Las marcas de descarga también aparecen en las listas online.
La navegación local ofrece Álbumes, Artistas, Playlists y Canciones, búsqueda
completa, ordenación y páginas de50 elementos. Transferencias y Almacenamiento
son herramientas separadas de esa navegación. Agrupar por álbum no solicita
descargarlo entero. Las descargas anteriores pueden actualizar sus fichas sin
volver a transferir audio; los archivos existentes se conservan.
En **Favoritos → Descargar originales** se prepara toda la selección actual
(hasta5.000 canciones), no solo la página visible. Se guarda como **Favoritos**
en **Descargas → Playlists**. **Actualizar descarga** renueva esa selección
manualmente: reutiliza originales completos y conserva como pistas individuales
las canciones desmarcadas. Cambiar el corazón no descarga ni elimina archivos.
Una preparación incompleta no reemplaza la selección anterior; una transferencia
ya preparada se retoma desde **Transferencias → Continuar**. No se descarga una
selección parcial cuando supera el límite.
El perfil local y el inventario se conservan tras caducar o cerrar la sesión
online. La renovación se ofrece dentro de la aplicación, sin cambiar de modo ni
reanudar transferencias. `/local` reproduce los originales desde OPFS, con cola,
posición, shuffle y repetición independientes del hilo online. Recuperar conexión
no abandona ese modo. La cola local se restaura en pausa; el perfil local no
autoriza llamadas a la API.
En modo offline no se permite marcar ni desmarcar favoritos. Las escuchas locales
se registran aparte de la cola: avances reales de audio, sin contar saltos de seek.
El reporte se conserva por cuenta al cerrar sesión y solo se envía al volver
explícitamente online con sesión válida de esa misma cuenta. Reintentar no duplica
estadísticas; se usa la fecha de escucha, no la de envío. No altera el hilo online
ni envía scrobbles a terceros. **Descargas → Almacenamiento** muestra tramos
pendientes y retenidos para revisión, sin activar envíos al consultar el panel.
Las respuestas de favoritos quedan aisladas por contexto de acceso. Al reintentar
una descarga inválida se completa primero la limpieza recuperable del intento
anterior; los archivos desconocidos no se eliminan automáticamente. Pausa cancela
un Play pendiente de obtener control local, sin alterar la cola online.

El panel de cola también funciona en la isla: añadir sin reproducir, seleccionar
una pista de la cola, mover siguientes, quitar entradas y vaciar siguientes.
Mantiene una sola aparición por pista y hasta5.000 canciones, con páginas de50.
Quitar de la cola no elimina archivos; quitar la actual pide confirmación y
conserva la pausa si estaba pausada. Cambiar siguientes no reinicia la actual.

La compilación de producción incluye un service worker de Angular para el
código, estilos e iconos de la aplicación, también sus pantallas diferidas.
Requiere HTTPS (o loopback) y una primera preparación con conexión. Después
permite abrir o recargar Descargas sin servidor; no basta `ng serve` para probarlo.
No cachea API, sesiones, audio remoto ni Socket.IO. Los originales e índices
locales se conservan aparte: cambiar la versión de la aplicación no los elimina.
Las actualizaciones no fuerzan recargas ni interrumpen una reproducción abierta.
No borres los datos del sitio para actualizar: también eliminarías tus descargas.
El navegador todavía puede retirar datos por cuota o acciones del usuario.
**Descargas → Almacenamiento → Comprobar aplicación offline** verifica los hashes
de los archivos públicos guardados. La primera comprobación necesita modo online
para obtener el manifiesto; después puede revisar la última referencia guardada
sin red. No recarga, activa versiones ni borra datos. Es una comprobación puntual,
no una garantía frente a futuras expulsiones del navegador. «Verificar archivos»
comprueba la música por separado.

Las descargas preparan portadas y letras después del audio. Para archivos
anteriores, **Descargas → Transferencias → Preparar portadas y letras** conserva
los originales. Los auxiliares se guardan junto al audio: cerrar sesión no los
elimina y eliminar la descarga también los retira. Una letra solo se sustituye
si mejora de texto a líneas o palabras; el ajuste de sincronía offline es local.
En la isla, portadas y letras nunca consultan servidores. Fallar estos auxiliares
no invalida música descargada. Los tamaños por canción corresponden al audio;
los auxiliares consumen también cuota del navegador.

La recuperación y la concurrencia cuentan con pruebas automatizadas y ensayos
aislados. Sigue pendiente la validación física y prolongada en Android
Chrome/Brave, incluidos cortes durante la preparación. Esas pruebas no se dan
por superadas únicamente por compilar o desplegar la aplicación.
No hay conversión de formatos. El reporte offline no se envía por recuperar red
mientras se permanece en la isla. No sincroniza cola, posición ni favoritos.
Sus checkpoints normalmente se guardan cada5s: un cierre forzado puede perder el
último tramo no confirmado; suspensión del navegador o fallo de almacenamiento
pueden ampliar esa ventana. La reproducción no depende de poder enviar el reporte.
Las migraciones incluyen0022 para recibos y ejecuciones offline. No se infieren
skips ni finalizaciones a partir de cierres técnicos. No hay una purga automática
de los recibos de deduplicación.
`npm run build:web && npm run test:offline-shell` comprueba la precarga,
integridad del build y exclusión del tráfico privado del worker.
`npm run test:offline-listens:pg` usa `HIRMOS_TEST_DATABASE_URL` exclusivamente
contra una base sintética local `hirmos_core_test`, en un esquema desechable.
`npm run test:offline-listens:browser` valida IndexedDB/reinicio en un perfil
temporal de Chromium; permite `CHROME_PATH` para usar un Chrome instalado.
En loopback, `/lab/local-session` comprueba renovación/cancelación con audio
sintético y transporte simulado, sin modificar cuentas, cookies o música real.

Transfiere por streaming con backpressure, dos descargas por usuario y ocho
globales en el proceso. Presupuesto de cabeceras12s con dos intentos; cuerpo
máximo30min e inactividad60s. Cancelar cliente cancela proveedor. Rechaza errores
XML/JSON/HTML presentados como HTTP200, respuestas parciales inesperadas y tamaños
inconsistentes. `no-store` impide que la caché HTTP sustituya el inventario offline.
En este corte solo archivos completos: `Range`/`If-Range` se rechazan explícitamente,
sin empalmar versiones. Una reanudación futura necesita validadores estables.

`npm run build:api && npm run test:downloads` prueba transporte HTTP real con
servidores efímeros loopback y audio sintético, sin PostgreSQL ni fuentes reales.
Incluye cancelación, límite simultáneo, truncamiento y `Retry-After`.

El almacenamiento experimental usa IndexedDB para el inventario y OPFS para
los bytes, separados por identidad estable de cuenta, nunca por sesión HTTP.
No convierte audio ni elimina descargas por logout o falta de espacio. Solo
marca un archivo listo después de cerrar/verificar su escritura y publicar un
manifiesto de recuperación; detecta ausencia, tamaño incorrecto y alteraciones
mediante una huella SHA-256 por bloques versionada (no es un checksum del origen).
La conciliación recupera un índice perdido cuando quedan manifiesto y archivo
válidos; conserva sin adoptar archivos ambiguos, sin borrarlos automáticamente.

Las colecciones comparten una copia de cada pista por cuenta. Una playlist se
lee completa a una revisión fija, no solo su página visible; se guarda esa
selección sin seguir ediciones remotas automáticamente. Tras recargar o volver
a entrar, continuar una descarga pendiente requiere una acción explícita.
Las completas se reutilizan; un archivo interrumpido se descarga desde el inicio.
El gestor cancela transferencias al cambiar de cuenta, respeta `Retry-After` y
comprueba que la respuesta pertenece a la cuenta solicitante. Borrar un archivo
local actualiza todas sus colecciones, nunca la biblioteca remota. El borrado
se registra antes de tocar los bytes para poder completarlo tras un corte.
Quitar una selección descargada conserva los archivos usados también por otras
selecciones o guardados individualmente. Eliminar archivos de todas las
selecciones requiere una confirmación distinta. Ambas operaciones se coordinan
con los escritores para que un trabajo anterior no restaure lo eliminado.

En un laboratorio local autenticado, `/lab/download-storage` permite ejecutar
pruebas con archivos sintéticos en un espacio separado y volver a inspeccionarlos
tras recargar. Ejecutar pruebas reemplaza únicamente sus datos sintéticos.
Requiere contexto seguro, IndexedDB, OPFS, Web Locks y WebCrypto; no tiene fallback
en memoria que simule persistencia. No prueba todavía reproducción, apertura sin
red, permiso de almacenamiento persistente ni compatibilidad Android/Brave real.
`npm test` incluye las pruebas unitarias de esta base.

## Backups del servidor

`npm run backup` crea un respaldo **sin cifrar** de una base Hirmos: dump custom,
originales de letras referenciados en el mismo snapshot, configuración elegida
explícitamente y manifiesto SHA-256. Requiere PostgreSQL cliente compatible,
Linux con `findmnt`, Node.js y acceso de lectura a datos/configuración Hirmos.
Requiere la migración `0021_backup_status.sql`; el rol de backup necesita además
SELECT/INSERT/UPDATE sobre `backup_status`, y el rol de API solo SELECT sobre ella.
No respalda la música del servidor musical ni descargas guardadas en navegadores.

Configura `HIRMOS_BACKUP_CONFIG` con la ruta absoluta de un JSON basado en
`tools/backup/config.example.json`, y `HIRMOS_BACKUP_DATABASE_URL` con la conexión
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

### Recuperación controlada

No restaures sobre una base en uso ni arranques la aplicación inmediatamente
después de importar el dump. Procedimiento para el esquema actual:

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

La limpieza de caché requiere migración `0020`: registra objetos sin referencia
y espera siete días desde su detección antes de eliminarlos. Publicación y GC
se coordinan con PostgreSQL; un hash republicado pierde su marca de huérfano.
Los temporales cuentan para cuota pero no se borran ciegamente; letras vigentes
y miniaturas protegidas no se expulsan para cumplirla. Los backups mantienen
sus letras referenciadas mientras copian el snapshot.

El mantenimiento diario de caché también elimina, en lotes de hasta 500 filas,
los respaldos JSON de selecciones de metadata cuyo plazo de restauración venció.
Conserva la selección actual, su revisión y cualquier pausa administrativa;
omite filas bloqueadas por una publicación/restauración concurrente. No cambia
la protección ni los plazos del recolector de archivos. Se verifica con
`node scripts/test-cache-lifecycle.mjs` en la base de pruebas aislada indicada
por `HIRMOS_TEST_DATABASE_URL`.

La revalidación de imágenes requiere migración `0023`. Una foto se comprueba
de nuevo a los 30 días; los avatares genéricos reconocidos por hash usan plazos
de 1, 2, 4 y 7 días, con jitter. No se reconoce cualquier placeholder ni se
identifican automáticamente artistas homónimos. Un placeholder conocido o un
error no reemplaza una foto disponible; el intento y el último objeto se
registran por separado. Los errores recuperables usan backoff y respetan
`Retry-After`. La precarga y las consultas comparten trabajo; PostgreSQL rechaza
publicaciones que intenten reemplazar una revisión más nueva.

La protección ampliada requiere migración `0024` y las dependencias opcionales
nativas de `sharp` correspondientes al servidor (`npm ci`, sin omitirlas).
Antes de publicar se decodifica el primer fotograma completo: máximo 12 MiB de
entrada, 16 millones de píxeles y 5 segundos de decodificación, dentro del
presupuesto de carga. Se conservan los bytes originales; no hay conversión.
Se reconocen por hash los placeholders estáticos de artista/álbum de Navidrome;
la migración reclasifica solo los conocidos y adelanta su revisión pendiente.

Al aceptar una imagen distinta se conserva **una versión anterior por clave**
(fuente, referencia de portada y tamaño), durante 30 días desde el reemplazo.
Revalidar bytes idénticos no rota ni prolonga ese respaldo. GC y cuota respetan
la referencia y cuentan cada archivo físico una sola vez; después del vencimiento
se aplica el período habitual de gracia de huérfanos. Una foto actual perdida,
corrupta o reconocida como placeholder puede recuperar automáticamente el respaldo
verificado. Esto no reconoce cualquier imagen errónea ni conserva continuidad si
la fuente cambia el identificador de portada.

Para recuperar explícitamente una versión previa, con API compilada,
`DATABASE_URL` y `HIRMOS_CACHE_DIR` configurados:

```bash
npm run images:restore -- --source SOURCE_ID --cover COVER_ID --size 320 --preview /tmp/previous-image
npm run images:restore -- --source SOURCE_ID --cover COVER_ID --size 320 --apply --expected-current-hash SHA256_ACTUAL_REVISADO
```

El primer comando no modifica la caché. El segundo solo actúa si la entrada sigue
siendo la inspeccionada y el respaldo aún es válido; bloquea durante 30 días el
hash descartado para evitar recuperarlo en el siguiente refresco. Opera sobre un
solo tamaño, consume la versión anterior y no consulta ni modifica la fuente.
Las imágenes guardadas antes de habilitar esta política pueden carecer de respaldo.

Las respuestas de portada usan ETag y `private, no-cache`: se puede conservar
el contenido, pero debe revalidarse. Las imágenes con carga diferida, incluidas
las cabeceras de artista y álbum, revisan al volver a la pestaña si pasaron
30 segundos. La comprobación puede devolver `304` sin descargar la imagen;
no fuerza una recarga de la aplicación ni modifica descargas offline.

Para corregir una imagen puntual, corregir primero la fuente y revisar el
resultado. Con API compilada y las variables `DATABASE_URL`,
`DATA_ENCRYPTION_KEY` y `HIRMOS_CACHE_DIR` configuradas en el entorno:

```bash
npm run images:refresh-artist -- --artist ARTIST_ID --preview /tmp/artist-preview.jpg
npm run images:refresh-artist -- --artist ARTIST_ID --apply --expected-hash SHA256_REVISADO
```

El primer comando solo consulta; el segundo refresca la variante 320 y las
variantes 128/640 ya existentes, incluso si la caché estaba fresca. No cambia
proveedores ni sube imágenes a la fuente. `npm run test:images:pg` verifica la
política y carreras entre instancias en un esquema temporal de la base local
`hirmos_core_test`, indicada por `HIRMOS_TEST_DATABASE_URL`.

### Pruebas transaccionales de reproducción

`npm run test:sessions:pg` usa también `HIRMOS_TEST_DATABASE_URL` local/desechable
y un esquema temporal propio. Comprueba listado privado, cierre selectivo/global,
auditoría atómica, concurrencia y desconexión real de sockets. Mi cuenta (`/account`)
permite gestionar sesiones del navegador; no son dispositivos ni pestañas. Cerrar
una no elimina playlists, cola o historial y cerrar las demás conserva la actual.
No expone tokens ni IPs. Mi cuenta permite cambiar contraseña confirmando la
actual: renueva esa sesión, cierra las anteriores y conserva la cola.
Administración/Cuentas permite buscar usuarios, modificar rol/activación con
reautenticación, reenviar/revocar invitaciones y consultar eventos de seguridad.
Nunca permite eliminar el último administrador activo. Reactivar una cuenta
no revive sus sesiones anteriores. No incluye borrado de cuentas ni MFA.

`npm run test:accounts:pg` verifica estas operaciones, carreras de credenciales,
versiones de edición, enlaces de un solo uso y rollback de auditoría en esquemas
temporales de la misma base local desechable. No envía correos ni usa datos reales.

Las garantías transaccionales de reproducción tienen una batería adicional con
PostgreSQL real y sockets locales. Tras `npm run build:api`, configura
`HIRMOS_TEST_DATABASE_URL` apuntando a una base **desechable** llamada
`hirmos_core_test` en `127.0.0.1` o `localhost` y ejecuta
`npm run test:playback:pg`. El script crea y elimina únicamente su esquema
temporal; rechaza otros hosts/nombres de base. No utiliza usuarios ni música
reales, ni necesita un servidor musical.

`npm run test:playlists:pg` usa la misma restricción de base desechable y un
esquema temporal independiente. Comprueba propietarios, reintentos, conflictos,
duplicados, ausencias y una lista de 5.000 entradas completa. Las playlists
requieren además la migración `0016`; no reutilizan listas de la cuenta musical
compartida.

`npm run test:queue:pg` valida prioridad, concurrencia, reintentos, confirmaciones,
guardado, deshacer, rollback y capacidad con la misma base desechable. La cola
requiere `0017`; `0018` conserva la procedencia de las nuevas listas guardadas
desde la cola para reanudar su aparición actual sin reemplazarla. Listas previas
sin procedencia no se emparejan por título o posición. La vista carga bloques de 100 filas; los mensajes periódicos
de progreso no retransmiten la cola completa. Favoritos y playlists resuelven
su colección completa en el servidor, sin limitarla a la página visible.

Playlists y cola admiten una sola entrada por pista de una fuente. Añadir un
álbum incorpora solo las que faltan, sin mover las existentes; un lote A–B–A
conserva A–B. Versiones distintas no se fusionan por título. La migración `0019`
normaliza datos anteriores: en playlists conserva la primera aparición; en una
cola conserva preferentemente la que está sonando, sin cambiar posición,
ejecución o historial. Requiere respaldo y despliegue coordinado. Descarta los
deshacer anteriores para que no restauren duplicados. `npm run test:unique:pg`
verifica la migración y esta política en esquemas locales desechables.

La repetición pertenece al hilo: desactivada, toda la cola o una pista. Se
conserva al pausar, recargar y transferir; iniciar otro contexto la desactiva.
Siguiente manual sale de repetir una pista sin apagar el modo. Toda la cola
recorre el orden visible, también si fue barajado, sin volver a sortearlo.
Anterior reinicia después de tres segundos; antes retrocede y solo vuelve al
final con repetición de cola. No se usa `audio.loop` independiente del servidor.
`npm run test:repeat:pg` comprueba estas reglas, ejecuciones nuevas, reintentos,
concurrencia, fallos e historial en la misma base desechable. Se reutiliza la
columna reservada `repeat_mode`; no requiere una migración adicional.

Vaciar siguientes conserva la pista actual. Quitar la última pista seleccionada
detiene y limpia el reproductor; no queda un Play habilitado sin destino.
Añadir a una cola vacía prepara las canciones sin iniciar audio; Play comienza
por la primera pendiente del orden existente. Las anteriores no se vuelven a
reproducir implícitamente. Los reportes tardíos no reactivan una ejecución detenida.

Para una prueba manual integrada con navegador, `scripts/serve-playback-fixture.mjs`
sirve el build final, autenticación y sockets reales contra esa misma base
**desechable**, previamente migrada. Usa los puertos locales 3313/3314 y genera
audio sintético; no contacta proveedores públicos. Ejecutar con
`HIRMOS_TEST_DATABASE_URL` y abrir `http://127.0.0.1:3313`; la consola indica la
cuenta ficticia. Dos pestañas nuevas representan dos reproductores independientes.
El control local `POST http://127.0.0.1:3314/__fixture/state` acepta JSON
`{"mode":"missing","track":"2"}`; modos: `healthy`, `missing`, `unavailable`,
`stall` y `corrupt`. `SIGUSR2` al proceso de este fixture corta sus sockets, no
el audio HTTP. Detenerlo y retirar únicamente su base/contenedor desechable al
terminar. No es parte del servidor productivo ni una prueba automática completa.

Con ese laboratorio activo y el build web actualizado, la regresión visual de
álbum y encabezado se ejecuta desde la raíz del repositorio:

```bash
HIRMOS_ALBUM_LAYOUT_LAB=1 HIRMOS_E2E_ORIGIN=http://127.0.0.1:3313 npm run e2e -w @hirmos/web -- album-mobile.spec.ts
```

Comprueba desbordamiento móvil (320/360/390 px), búsqueda y menú hasta 760 px,
texto ampliado, botones de descarga y escritorio con menú expandido/contraído.
Usa cuentas y descargas sintéticas en contextos aislados de Chrome; no sustituye
la validación física en Android. Rechaza orígenes distintos del laboratorio.

Para revisar la legibilidad móvil de recientes y pistas de álbum, iniciar el
mismo fixture con `--track-layout`. Añade títulos largos y un artista distinto
al conjunto sintético, y puebla recientes sin generar escuchas reales. No usar
esta opción para validar estadísticas de historial.

```bash
HIRMOS_TRACK_LAYOUT_LAB=1 HIRMOS_E2E_ORIGIN=http://127.0.0.1:3313 npm run e2e -w @hirmos/web -- track-layout.spec.ts
```

Comprueba títulos y controles a 320/360/390/412 px, texto ampliado, indicadores
de descarga, Play/Pausa, favoritos y conservación del diseño de álbum en escritorio.

El fixture admite además `HIRMOS_FIXTURE_CATALOG_FILE` con una muestra JSON
privada fuera de este repositorio (versión1, `albums`, `songs` y `covers` con
raster base64). Importa solo campos permitidos de metadatos y portadas, con
límites de tamaño; no importa URLs, credenciales, cuentas ni audio. Mantener
las muestras reales fuera de Git público. El audio sigue siendo un tono
sintético de180segundos, no la grabación ni su duración real. La cola, favoritos
y escuchas de prueba permanecen en la base desechable. Los recientes se pueblan
artificialmente: este modo no valida estadísticas reales.
`catalog-layout.spec.ts` usa esa misma variable y origen loopback para comprobar
la presentación con la muestra, incluidas portadas y ausencia de requests externos.
También verifica escritorio a 1077/1280/1920 px con menú lateral expandido y
contraído: metadatos, favorito directo, controles alineados y barra de 76 px.
Las tarjetas de recientes comparten distribución en móvil y escritorio:
portada e identidad arriba, controles debajo y título de hasta dos líneas.
El diseño compacto de las listas sigue limitado a móvil; en álbum móvil,
el favorito se gestiona desde las opciones de cada canción.

Las listas compartidas (populares de artista, Biblioteca→Canciones, búsqueda,
Favoritos, géneros, actividad y canciones de hábitos) usan también la fila
compacta móvil. Conservan sus vínculos y métricas; el carrusel de recientes
tiene su propia distribución. Escritorio conserva metadatos y favorito directo.
Quitar desde el menú de Favoritos retira la fila solo tras confirmación; ante
fallo conserva la canción. Al retirarla se cierra su menú.

```bash
HIRMOS_FIXTURE_CATALOG_FILE=/ruta/privada/muestra.json HIRMOS_E2E_ORIGIN=http://127.0.0.1:3313 npm run e2e -w @hirmos/web -- shared-track-lists.spec.ts catalog-layout.spec.ts
```

La regresión de listas recorre las ocho vistas a320/360/390/412 y1077/1280px,
incluye scroll de populares, texto ampliado, navegación al álbum y favorito
desde menú/directo. Usa datos visuales simulados en actividad/hábitos/género,
sin insertar escuchas ni conectar el laboratorio a producción. Playlists,
cola y Descargas tienen componentes propios; no se rediseñan en este ajuste.

El protocolo de reproducción v5 y las playlists requieren las migraciones `0013` a `0019`, API y web de la
misma versión. Las pestañas anteriores deben recargarse; no se admiten comandos
antiguos sin identidad de ejecución. El registro de actividad se confirma junto
con cada comando y un trabajador interno actualiza el historial después, sin
añadir Redis ni otro proceso de despliegue.

Los fallos aislados de audio admiten recuperación acotada y después un salto
registrado al siguiente elemento del orden actual. Tres fallos consecutivos o
el presupuesto compartido agotado detienen los saltos; los bloqueos confirmados
de servicio, sesión o conexión local no recorren la cola. La interfaz
ofrece motivo, detalle de incidentes y reintento explícito. Los fallos técnicos
no se contabilizan como rechazo musical ni como finalización. Las pruebas
automáticas cubren concurrencia, rollback, intentos tardíos y límites; no
sustituyen pruebas de audio en dispositivos y navegadores reales.

El permiso de autoplay es un estado de espera, no un fallo de pista. Conserva
cola y posición confirmada y ofrece continuar mediante un gesto local cuando el
navegador lo exige. No genera incidentes ni saltos. Los avisos técnicos se pueden
cerrar por completo y recuerdan el cierre por cuenta/navegador; su historial
queda accesible en la cola. No se garantiza autoplay sin interacción en todos
los navegadores.

Los avisos vigentes se distinguen del historial y se vinculan a una ejecución
e intento concretos. Una omisión deja de ser aviso al confirmar avance real de
la siguiente pista o cambiar explícitamente de reproducción; cargar, pausar,
volver a esa canción o recargar no la reactiva. Los bloqueos aún pendientes
conservan su explicación y acciones, también al transferir el control.
Esto no modifica los tiempos de recuperación ni borra las incidencias.

La resolución por lote conserva resultados parciales y causas por pista: una
caída temporal no se presenta como contenido inexistente. La recuperación y
precarga respetan la espera solicitada por el proveedor; una pausa concurrente
con un fallo conserva la pausa y habilita el reintento explícito. No se añaden
servicios ni dependencias de infraestructura para este mecanismo.

Los archivos de este repositorio no incluyen credenciales, inventario de
infraestructura ni configuración real de producción.

## Imágenes lossless con CUE

El repositorio incluye una herramienta independiente para materializar una
imagen FLAC o APE acompañada por `.cue` como pistas FLAC que Navidrome pueda indexar.
No forma parte del backend ni convierte a Hirmos en servidor de archivos.

El análisis predeterminado no escribe nada:

```bash
npm run cue:split -- "/music/Artist/Album"
```

Después de revisar el plan, la creación se solicita explícitamente:

```bash
npm run cue:split -- --apply "/music/Artist/Album"
```

La herramienta acepta imágenes lossless FLAC o APE, comprueba si las pistas ya
existen, rechaza conjuntos parciales o ambiguos, produce FLAC, escribe metadata
y portada, y valida tanto cada salida como la identidad del PCM concatenado
antes de publicarla. Nunca elimina ni mueve la imagen o el `.cue` originales.
La generación y las validaciones ocurren primero en almacenamiento temporal
local; después copia cada resultado a un nombre oculto, verifica su SHA-256 y
lo publica. Esto permite usar destinos SMB/GVFS que no ofrecen las operaciones
de reescritura que el muxer FLAC necesita al cerrar un archivo. Conserva el
audio anterior al primer `INDEX 01`, admite portadas incrustadas e ISRC/disco,
y publica sin reemplazar destinos existentes. Usa un bloqueo por carpeta y
diario para recuperación explícita con `--recover` tras una interrupción.
Al finalizar crea o actualiza `.ndignore` para que Navidrome excluya solamente
la imagen original y continúe indexando las pistas separadas.

Las capacidades, límites y procedimiento completo están en
[`tools/cue-splitter/README.md`](tools/cue-splitter/README.md).

## Importación de historial

Hirmos puede incorporar escuchas anteriores sin depender en tiempo de ejecución
de una API privada del servidor musical. El archivo de entrada es JSON Lines y
cada línea contiene `externalEventId`, `remoteTrackId` y `occurredAt`. La
operación exige asociar explícitamente el archivo con un usuario Hirmos, una
fuente y un proveedor; es transaccional e idempotente.

```bash
DATABASE_URL=postgres://hirmos_app:example@127.0.0.1:5432/hirmos \
HIRMOS_HISTORY_USER_EMAIL=listener@example.test \
HIRMOS_HISTORY_PROVIDER=example-export \
HIRMOS_HISTORY_FILE=/secure/path/history.jsonl \
npm run history:import
```

Los alias confirmados de un artista pueden agruparse sin alterar los metadatos
del servidor original mediante `npm run catalog:link-artists`. No se realiza
unión automática sólo por semejanza textual.

Las fichas reúnen los álbumes de esas identidades confirmadas dentro de la misma
fuente. El contador de canciones usa pistas activas únicas, no la suma del tamaño
de los álbumes: participar en un recopilatorio no lo convierte en discografía
propia. Antes de completar el catálogo local, el contador se omite.

Para elegir explícitamente la variante cuya foto, biografía y populares se
presentan al abrir cualquiera de sus alias, aplicar la migración `0025` y usar:

```sh
HIRMOS_SOURCE_ID="$SOURCE_ID" \
HIRMOS_CANONICAL_ARTIST_NAME='Example Artist' \
HIRMOS_ARTIST_IDS='artist-main,artist-alias' \
HIRMOS_PREFERRED_ARTIST_ID='artist-main' \
npm run catalog:link-artists
```

Requiere `DATABASE_URL` y `SOURCE_ID` en el entorno. La preferencia debe pertenecer al grupo;
no se cambia por popularidad ni se fusionan grupos ya distintos. Sin preferencia,
se conserva la variante solicitada para los metadatos externos. No se modifican
los IDs de canciones, colas ni descargas. `npm run test:artists:pg` verifica estos
casos en un esquema temporal de la base local de pruebas.

MusicBrainz es una fuente opcional de identificadores públicos: consultar su
API no exige una cuenta y Hirmos no depende de ella para calcular hábitos. Las
uniones dudosas siempre requieren confirmación explícita.

## Licencia

Hirmos se distribuye bajo la
[GNU Affero General Public License v3.0](LICENSE), exclusivamente en su versión
3 (`AGPL-3.0-only`).

### Traducción opcional de biografías

El proveedor independiente `wikipedia-translation` usa Google Cloud Translation
Basic v2 con `model=nmt` y texto plano. Requiere migración 0053, habilitación
explícita del proveedor de biografía y `GOOGLE_TRANSLATION_KEY_FILE` en el servidor.
La clave nunca se distribuye a la PWA ni al APK. `TRANSLATION_DAILY_CHARACTERS`
limita reservas a 10.000 por día como máximo, con calendario del Pacífico.
Cada intento consume reserva; no se reembolsa un resultado incierto.

Solo traduce artículos cuya entidad coincide con el artista confirmado cuando
falta inglés; los errores de red no se interpretan como ausencia. Los idiomas
compatibles se recorren por código en orden estable. PostgreSQL conserva original,
revisión, hash y traducción. El mismo texto reutiliza la caché aunque cambie la
revisión; leases evitan traducciones simultáneas. Un fallo tras enviar una petición
puede requerir repetirla: la API externa no ofrece una garantía de cobro único.

La ficha identifica la traducción automática, muestra atribución a Google Translate
y enlaza al original. Cuota o credenciales fallidas no bloquean otros proveedores.

Las fichas incluyen «Canciones en tu biblioteca», una lista paginada por crédito
del artista confirmado que conserva cada ID y álbum, independiente de Populares.
Biblioteca/Artistas permite filtrar por artistas con álbumes antes de paginar.

El archivo privado `HIRMOS_METADATA_REPORT_FILE`, cuando habilita entregas,
requiere `startAt` ISO UTC (además de fuente, canal y destino) para delimitar el
primer pase notificable y evitar el envío de reportes históricos acumulados.
SMTP reutiliza `MailProvider`; los estados de entrega incierta requieren revisión.

## Reporte opcional de escuchas a ListenBrainz

En **Mi cuenta → Escuchas en ListenBrainz**, cada usuario puede vincular su propio
User Token y autorizar el envío de escuchas nuevas. Hirmos no crea cuentas externas
ni usa el token de rankings para esta función. El token se valida y guarda cifrado
con `DATA_ENCRYPTION_KEY`; nunca se devuelve al navegador.

Solo se envían ejecuciones iniciadas desde la activación que alcancen media
canción o cuatro minutos, lo menor. La PWA offline conserva sus recibos y los
importa al volver explícitamente online. No se importa historial anterior ni se
envía `playing_now`. Desvincular borra la credencial y cancela pendientes; una
petición ya recibida por ListenBrainz puede terminar.

La migración `0054_listenbrainz_scrobbling.sql` añade conexiones y entregas
PostgreSQL. El proyector de actividad y el importador offline escriben las entregas
en su misma transacción, sin HTTP en reproducción. Un worker usa leases y payloads
inmutables, comparte el límite ListenBrainz de 1,5 segundos y limita cada entrega
a ocho intentos/24 horas. No reintenta errores de autorización o de datos, ni
JSON inválido. Las entregas retenidas aparecen en la cuenta para revisión; no hay
editor ni reenvío manual en esta unidad. Un token rechazado requiere desvincular y
vincular otra vez; no recupera escuchas anteriores a la nueva activación.

Se conservan artista/título/álbum/duración y fecha originales del envío. No se
asigna un MBID exacto a partir de Populares. La deduplicación interna y de
ListenBrainz no cubre importaciones paralelas hechas por otras aplicaciones.

Verificación: `npm run build:api` y, con PostgreSQL temporal exclusivo,
`HIRMOS_TEST_DATABASE_URL=postgres://postgres:example@127.0.0.1:55447/hirmos_core_test node scripts/test-scrobbling.mjs`.
