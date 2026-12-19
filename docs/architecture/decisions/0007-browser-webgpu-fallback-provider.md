# 0007. Proveedor de respaldo en navegador: audio HLS público, modelos cuantizados y caché propia en IndexedDB

- Status: accepted
- Date: 2026-12-19
- Amends: [0005](0005-separated-data-ownership-and-ephemeral-audio.md)

## Context and drivers

La extensión dependía por completo del servicio local companion: con el servicio apagado, o en un equipo sin él, no había subtítulos (`scenario:graceful-degradation`). El puerto `SubtitleProvider` de la ADR 0001 ya permitía añadir un segundo motor sin tocar el planificador ni el overlay (`scenario:provider-swappability`), y el roadmap dejaba para la apertura de la fase 5 dos decisiones: cómo obtiene el audio un motor que vive en el navegador y qué modelos cuantizados usa. La ADR 0005 asignaba a la extensión únicamente las preferencias y pedía reabrirse aquí para fijar la cuota y la evicción de la caché en el navegador. Siguen vigentes el coste cero y la ejecución local sin enviar audio a terceros (`constraint:business.constraints`), la prohibición de leer cookies o credenciales de Twitch (`constraint:architecture.trust`) y la ventana adelantada de la ADR 0002.

## Options considered

1. Offscreen Document de Manifest V3 que descarga los segmentos HLS públicos `Audio_Only` de la ventana, Whisper `base` multilingüe en WebGPU (`onnx-community/whisper-base`, codificador fp32 y decodificador de 4 bits, unos 205 MB) y los pesos OPUS-MT de 8 bits del par elegido (`Xenova/opus-mt-<origen>-<destino>`, unos 110 MB), con caché propia de ventanas en IndexedDB. Coste: permisos de host para `gql.twitch.tv`, `usher.ttvnw.net` y el CDN de VOD, que es el patrón amplio `*.cloudfront.net`; dependencia de una ruta de acceso no documentada por Twitch; precisión inferior a la del servicio local.
2. La misma captura con Whisper `small`: mejor precisión multilingüe, a cambio de unas tres veces más descarga y memoria de GPU, fuera del alcance de muchos portátiles.
3. `chrome.tabCapture` del audio de la pestaña en tiempo real: no necesita hosts de Twitch, pero el audio solo existe después de sonar, así que rompe la ventana adelantada de la ADR 0002, cada subtítulo llega segundos tarde y exige un clic en la extensión por pestaña.
4. Motor en navegador sin caché persistente: evita enmendar la ADR 0005, pero reprocesa en un motor lento cada ventana al retroceder o al reabrir el VOD.

## Decision

Añadir a la extensión un segundo adaptador del puerto, `BrowserWebGPUProvider`, cuyo motor vive en un Offscreen Document, porque el worker en segundo plano se suspende a los 30 segundos de inactividad y los modelos cargados deben sobrevivir a un mensaje. El motor pide el token de reproducción público del VOD, lee su lista `Audio_Only`, descarga solo los segmentos MPEG-TS que cubren la ventana, extrae el AAC, lo decodifica a 16 kHz mono y aplica los tres pasos de la ADR 0003: trocea por energía, detecta con Whisper el idioma de cada tramo, descarta los que no son del idioma origen cuando el filtro está activo, y traduce conservando los tiempos. Todas las peticiones a Twitch salen sin cookies ni credenciales y solo hacia URLs construidas a partir de un identificador numérico de VOD o validadas contra el host del CDN.

Los pesos se descargan de `huggingface.co` en el primer uso, cada repositorio en el commit fijado en `extension/src/offscreen/model-catalog.ts` para que un cambio posterior en su rama principal no altere lo que descarga una instalación nueva, y los conserva la Cache API del navegador; los binarios WebAssembly de ONNX Runtime viajan dentro de la extensión, porque Manifest V3 prohíbe el código alojado en remoto. Whisper corre en WebGPU y la traducción en el backend wasm.

La extensión pasa a poseer, además de las preferencias, una caché regenerable de las ventanas que produce su propio motor, en IndexedDB y con la misma clave `(vod_id, idiomas, modo, ventana)`. Su política replica la del servicio local: caducidad a los 7 días, máximo de 5000 entradas expulsando primero la menos usada recientemente, y una entrada corrupta o caducada cuenta como fallo y se borra. No replica ni sincroniza la caché del servicio.

La selección es otro `SubtitleProvider` que envuelve a los dos adaptadores según la preferencia `providerMode` (`auto` por defecto, `local`, `browser`). En `auto` el servicio local va siempre primero y el motor del navegador entra solo cuando el servicio es inalcanzable (conexión rechazada o `/v1/health` sin respuesta); un error tipado de un servicio que responde se muestra tal cual. Sin adaptador WebGPU el motor se declara no disponible y el popup conserva el estado desconectado del servicio.

## Consequences

- Más fácil: usar la extensión sin instalar el companion; seguir viendo subtítulos cuando el servicio cae; retroceder sobre ventanas ya procesadas por el navegador sin repetir inferencia, también tras reiniciar el navegador.
- Más difícil: la primera ventana espera la descarga de unos 300 MB de modelos; el troceo por energía y la detección de idioma por tramo son menos precisos que el VAD y el filtro híbrido del servicio, y no hay separación de voces; el acceso a `gql.twitch.tv` y `usher.ttvnw.net` usa el identificador de cliente del reproductor web y puede romperse si Twitch lo cambia; el paquete de la extensión crece unos 27 MB por el binario wasm; el permiso `*.cloudfront.net` es amplio y deberá justificarse en la revisión de una tienda.
- Prohibido: enviar cookies, cabeceras de sesión o credenciales en las peticiones a Twitch o al CDN; descargar la pista de vídeo o segmentos fuera de la ventana; cargar código o binarios wasm desde un host remoto; cargar un modelo sin revisión fijada o de un par sin entrada en el catálogo; llamar a `127.0.0.1` desde el Offscreen Document; aceptar mensajes del motor que vengan de un script de contenido; activar el motor del navegador ante un error tipado de un servicio local que responde; hacer que un fallo de la caché haga fallar una ventana.

## Fitness function

Pruebas unitarias con dobles, sin red ni GPU: el selector (servicio sano, inalcanzable, error tipado, sin WebGPU, modos forzados), la caché sobre una implementación de IndexedDB en memoria (acierto tras reinicio, caducidad, expulsión por uso, entrada corrupta), el adaptador y su cliente del Offscreen Document (un solo documento, cancelación, tiempo límite), la lectura de listas HLS y la restricción de hosts y de credenciales, el demultiplexor MPEG-TS, el troceo por energía y el pipeline con tramos mixtos (idioma origen, otro idioma, idioma destino y silencio) comprobando el filtro y la conservación de tiempos. La inferencia real en WebGPU se comprueba a mano con la sección del motor en navegador de `docs/mvp-verification.md`.

## Review trigger

Reabrir si Twitch cambia o cierra el acceso público a la lista `Audio_Only`, si una tienda rechaza el permiso de host del CDN, si un modelo de voz mayor cabe en WebGPU con latencia aceptable en portátiles, si la auditoría de licencias de la fase 6 objeta alguno de los pesos convertidos, o si se añade un proveedor remoto (Arquitectura C).
