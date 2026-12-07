# Reproducción, offline y ListenBrainz

[Volver al README](../README.md)

## Continuidad online

Cada usuario tiene una cola y sesión durables. Solo el dispositivo con el permiso
vigente reporta progreso autoritativo; los demás pueden actuar como controles.
**Reproducir aquí** transfiere el control conservando la ejecución. Pausar, buscar
posición o transferir no crean por sí mismos otra escucha; repetir una canción sí
inicia otra ejecución. No se garantiza autoplay sin un gesto local del usuario.

Las playlists y colas evitan repetir el mismo ID de pista. Dos archivos distintos
siguen siendo dos pistas aunque compartan título. Editar una playlist no altera
la copia ya cargada en la cola. Los fallos técnicos tienen recuperación acotada y
no se registran como rechazos musicales ni como canciones terminadas.

## Descargas y modo local

**Descargas** guarda originales de pistas, álbumes, playlists y Favoritos en el
navegador. No convierte formatos: si el navegador no reproduce el original, no
lo reemplaza silenciosamente. Cerrar sesión no borra descargas ni las comparte
con otra cuenta. La música usa OPFS; el inventario, IndexedDB.

Offline tiene cola y posición propias, restauradas en pausa. Recuperar Internet
no abandona el modo local. No se editan favoritos offline. Las playlists descargadas
son snapshots: **Actualizar descarga** es explícito y reutiliza archivos completos.
Favoritos descarga la selección completa, hasta 5.000 pistas, no solo la página.
Una descarga interrumpida se retoma desde el inicio del archivo.

Las portadas y letras se preparan después del audio; su fallo no invalida la música.
En modo local no consultan servidores. **Descargas → Almacenamiento** permite
verificar archivos y la aplicación offline por separado. El service worker guarda
el shell público, no API, sesiones, audio remoto ni Socket.IO.

La apertura offline necesita HTTPS o loopback y preparación previa con conexión.
El navegador puede suspender reproducción o expulsar almacenamiento. No borres los
datos del sitio para actualizar la PWA. Las comprobaciones de integridad son
puntuales, no una garantía de conservación futura.

## Historial interno y escuchas externas

Los avances offline se guardan por cuenta y se importan al volver **explícitamente**
online con esa misma cuenta; recuperar red mientras sigues offline no los envía.
La importación conserva su fecha y deduplica recibos, sin modificar la cola online.
Los checkpoints normales son cada 5 s; un cierre forzado puede perder el último
tramo, y una suspensión puede ampliar esa ventana.

El historial de Hirmos es independiente del envío opcional a ListenBrainz.
En **Mi cuenta → Escuchas en ListenBrainz** introduce tu User Token y acepta el
envío. No se crean cuentas externas ni se reutiliza el token de rankings.
El servidor valida la cuenta y guarda el token cifrado, sin devolverlo al cliente.

| Situación | Regla de envío |
| --- | --- |
| Inicio anterior a la activación | No se exporta. |
| Escucha nueva | Cuenta al acumular media duración o cuatro minutos, lo menor. |
| Tema de 10 min escuchado 3 min | No alcanza el umbral externo. |
| Pausa o salto de posición | No añade tiempo escuchado. |
| Transferencia online entre dispositivos | Conserva la ejecución; no crea otra entrega. |
| PWA offline que vuelve online | Importa sus ejecuciones elegibles; no se fusionan con ejecuciones online distintas. |
| Repetición de la canción | Nueva ejecución, con su propio umbral. |

No espera al final del tema ni envía `playing_now`. El payload conserva
artista/título/álbum/duración y fecha. Incluye `recording_mbid` cuando existe una
identidad única y vigente del archivo, sin inferirla desde Populares. Si no existe,
se envían los nombres; no se reescriben ni reenvían escuchas antiguas.
Una outbox PostgreSQL comparte el limitador LB de al menos 1,5 s y admite hasta ocho
intentos en 24 h para fallos recuperables. No reintenta autorización ni datos
inválidos; las entregas retenidas aparecen en la cuenta. No hay editor ni reenvío
manual de esas entregas.

Desvincular elimina la credencial y cancela pendientes. Una solicitud ya recibida
por LB puede terminar. Reconectar empieza una activación nueva, sin rescatar el
historial anterior. La deduplicación no cubre envíos paralelos de otras apps.

La integración tiene pruebas de umbral, transacciones, offline y continuidad.
Las pruebas físicas prolongadas de offline y cambio de dispositivo siguen siendo
necesarias; no se dan por aprobadas por compilar o desplegar.

## Letras

El orden de búsqueda es AMLL → LRCLIB → OpenSubsonic. Las letras válidas se guardan
y reutilizan; un fallo temporal no las sustituye por una ausencia. Búsqueda e
identidad/versiones tienen límites y comprobaciones. Las letras descargadas y el
ajuste de sincronía local se conservan separados de las consultas online.
