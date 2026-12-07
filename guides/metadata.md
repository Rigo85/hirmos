# Metadatos de artistas

[Volver al README](../README.md)

El catálogo y el audio pertenecen a la fuente OpenSubsonic. El enriquecimiento
independiente añade información mediante un contrato por capacidad y proveedores
sustituibles. Está integrado en el servidor; su activación sigue siendo explícita.
No confundir una capacidad opcional con un prototipo ni con cobertura garantizada.

## Fuentes y activación

| Capacidad | Fuente en el modo independiente |
| --- | --- |
| Identidad, alias, créditos, enlaces y evidencia de versiones | Copia SQL local de MusicBrainz. |
| Géneros | MusicBrainz SQL y géneros del catálogo. |
| Biografía | Wikipedia de la identidad corroborada; inglés preferido. |
| Foto | Referencias corroboradas de Wikidata/Wikimedia Commons. |
| Populares y relacionados | ListenBrainz, con correspondencia al catálogo local. |
| Traducción opcional de biografía | Google Cloud Translation Basic v2/NMT. |

Configura PostgreSQL, todas las migraciones, `HIRMOS_CACHE_DIR`,
`MUSICBRAINZ_DATABASE_URL` y los proveedores/orígenes del registro antes de usar
`HIRMOS_METADATA_MODE=independent`. La [guía SQL](../tools/musicbrainz-sql/README.md)
detalla el dataset, perfil, permisos y reportes. `LISTENBRAINZ_TOKEN_FILE` es una
credencial de consultas de metadatos, diferente de las conexiones personales.
Activar el runtime no configura proveedores ni confirma artistas por sí solo.

El valor predeterminado sigue siendo `legacy`; conserva adaptadores anteriores,
incluido Last.fm opcional. Esa compatibilidad no debe presentarse como requisito
del modo independiente. Los dos modos no deben publicar sobre los mismos campos
simultáneamente. En independiente, las fotos de artistas no vuelven al cargador
legado de Navidrome; las carátulas de álbumes/pistas mantienen el adaptador musical.

## Identidad y uniones

Se compara el artista con nombres, alias y créditos de la copia SQL, usando todo
el repertorio local de su grupo. Una pista discriminante puede bastar; contar
copias o disponer de una foto no demuestra identidad. Un homónimo con la misma
base de título invalida esa pista como discriminante, aunque cambie su duración.
La vía de nombre/alias artístico único permanece cuando el conjunto completo de
candidatos la respalda. Los casos ambiguos quedan para revisión.

Identidad, relaciones y géneros de MusicBrainz no usan HTTP como alternativa.
Se leen con una generación validada y snapshots de solo lectura. No hay un corte
global de 45 s por artista: los leases se renuevan mientras progresa. Permanecen
límites técnicos por consulta, bloqueo, inactividad y volumen, documentados en
la guía SQL; nunca se publica una respuesta truncada como búsqueda completa.

Las uniones **solo afectan a artistas**. Espacios, mayúsculas y diacríticos
permitidos se normalizan; signos, artículos y erratas se proponen para revisión.
No se fusionan IDs de canciones ni álbumes. Nombres genéricos, separaciones
manuales y conflictos entre grupos no se resuelven con esa regla automática.
Una colaboración tampoco se divide ciegamente por comas o `&`.

El representante activo respeta la preferencia manual y las reglas de grafía.
La confirmación manual se conserva mientras quede una variante compatible;
pausas y revocaciones abarcan el grupo. Los cambios contradictorios requieren
revisión. No se reactiva una identidad revocada al cambiar de representante.

## Populares

Se recorre el ranking en orden y se busca cada canción en **toda la biblioteca
del artista confirmado**. No se exige el mismo álbum ni un MBID exacto del archivo
para seleccionar por canción. Título, créditos, versión y duración deben ser
compatibles; esta selección no asigna identidad de grabación al archivo.

La evidencia del álbum/disco local prevalece sobre duraciones de otro disco cuando
permite corroborar la versión. Un directo no toma la posición ni cifra de estudio.
Álbumes homónimos, ediciones mixtas o datos insuficientes quedan desconocidos: no
son estudio confirmado. No se deduce un directo de una palabra como «Alive».

Cada canción aparece una vez en Populares y conserva la posición y cifra de la
entrada elegida de ListenBrainz, **sin sumar versiones**. Entre copias compatibles
se prefiere evidencia de edición local, después la copia previa válida y un
criterio estable. La regla no se extiende a favoritos, actividad, biblioteca,
playlists ni descargas. Las tolerancias y limpieza de consulta no cambian etiquetas.

Confirmar el artista no garantiza que exista una pista local compatible con cada
entrada del ranking. Un dato mal anotado o una regrabación sin identificar siguen
siendo límites de las fuentes; esto no es reconocimiento acústico.

## Biografías, fotos y conservación

La biografía mostrada es inglesa; se prefiere el original inglés. Si falta,
el proveedor opcional de traducción puede usar otra Wikipedia del mismo artista,
guardando idioma, original, revisión, hash y traducción. Se identifica como
traducción automática. Inglés no significa mayor veracidad editorial.

`GOOGLE_TRANSLATION_KEY_FILE` y el proveedor `wikipedia-translation` deben estar
habilitados; `TRANSLATION_DAILY_CHARACTERS` limita reservas a 10.000 por día como
máximo. Se reutiliza el texto traducido mientras el original no cambie. Un error
no se interpreta como ausencia del inglés ni borra una traducción válida.

Fotos y textos conservan autor, licencia y URL cuando existen. La ausencia de esos
campos **no bloquea por sí sola la publicación** ni autoriza a inventarlos.
Sí se exigen identidad/procedencia compatibles y validación técnica de la respuesta.
Las imágenes se comprueban por sus bytes; la miniatura usa su propio formato,
no el del original. No hay conversión general TIFF/GIF implementada.

Errores temporales y vacíos no destruyen selecciones válidas. Evidencia, intento,
selección y revisión se guardan por separado; respuestas antiguas no publican
sobre una revisión nueva. La reversión conserva una selección anterior durante
30 días y pausa la publicación. El mantenimiento elimina JSON vencidos en lotes
acotados, sin cambiar la selección actual. Esto no acredita renovación: una prueba
«desde cero» debe excluir enriquecimiento heredado y mantener el catálogo.

## Identidad de grabaciones y escuchas

En modo independiente, después de sincronizar el catálogo se programa un pase
SQL de correspondencias para los artistas con entradas nuevas o modificadas.
También se reconcilia cada minuto para recoger nuevas identidades o generaciones
MusicBrainz. No depende de Populares. Una entrada sin cambios no vuelve a recorrer
el repertorio; el primer pase cubre el catálogo identificado existente.

La tarea durable conserva firma, generación, estado y error en
`metadata_recording_scans`. Respeta pausas de identidad y revisiones manuales.
Las coincidencias ambiguas quedan documentadas, sin asignar un MBID arbitrario.
Seis intentos técnicos con espera exponencial; al agotarse, revisar `last_error`.

Las escuchas nuevas pueden incluir `recording_mbid` cuando Hirmos dispone de
una identidad única y vigente del archivo. Sin ella, se envían los nombres como
antes. No se consulta MusicBrainz durante la reproducción, no se toma la identidad
de una selección aproximada de Populares y no se reenvían escuchas antiguas.

## Refresco y diagnóstico

La sincronización de catálogo y el barrido planifican trabajo durable. Cambios
de identidad, entradas, política o generación SQL pueden requerir reevaluación;
las pausas del operador se conservan. La lectura de fichas usa datos publicados,
sin esperar a proveedores. **Revalidar populares** solicita solo esa capacidad.

Las peticiones LB API/Labs, incluidos scrobbling y reintentos, comparten un
intervalo mínimo de 1,5 s coordinado por PostgreSQL; `Retry-After` y cuotas pueden
alargarlo. SQL local no usa esa espera. Solo Populares admite una recomprobación
a los 15–30 min por episodio de JSON/esquema inválido; no aplica a envío de escuchas.

Consulta las CLI de revisión en la guía SQL. Para uniones, con `DATABASE_URL`,
`HIRMOS_SOURCE_ID` y `HIRMOS_REVIEWER` configurados de forma privada:

```bash
node scripts/review-artist-unions.mjs list
node scripts/review-artist-unions.mjs undo AUDIT_UUID
node scripts/review-artist-unions.mjs reject LEFT_ARTIST_ID RIGHT_ARTIST_ID
node scripts/review-artist-unions.mjs pause ARTIST_ID PROVIDER
node scripts/review-artist-unions.mjs resume ARTIST_ID PROVIDER
```

`npm run catalog:link-artists` permite uniones manuales auditadas y reversibles;
no debe ejecutarse como un buscador sin revisar sus entradas. Las correcciones de
identidad necesitan revisión con contexto esperado, evidencia e ID idempotente.
El actualizador de la copia MusicBrainz sigue siendo un componente pendiente.

After recording discovery, a durable local reselection request survives concurrent
Populares work. It reuses valid cached ranking evidence without forcing a provider
request, while preserving manual refresh requests, pauses and retry backoff.
