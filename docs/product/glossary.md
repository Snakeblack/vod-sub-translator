<!-- ospec:section glossary -->
# Glosario — vod-sub-translator

| Término | Definición en este proyecto |
| :--- | :--- |
| **VOD** | *Video on Demand* de Twitch accesible en `/videos/<vod_id>` con línea temporal navegable y pista HLS `Audio_Only`. |
| **VOD ID** | Identificador estrictamente numérico de un VOD público de Twitch (`^\d+$`), única referencia de origen aceptada por el servicio local. |
| **Ventana (Window)** | Intervalo acotado y alineado de tiempo del VOD (p. ej. 30–60 s) que se descarga, procesa y cachea como unidad atómica. |
| **Look-ahead** | Estrategia de planificación que procesa una o varias ventanas inmediatamente posteriores a `video.currentTime` para mostrar subtítulos sin desfase. |
| **Cue** | Unidad individual de subtítulo con `start_sec`, `end_sec`, `text` (traducido), `source_lang` detectado y metadatos mínimos para pintarla en el overlay. |
| **Modo solo idioma origen** | Regla de filtrado que conserva únicamente los segmentos cuya detección de idioma coincide con `source_lang` y descarta cualquier otro idioma (ej. comentarios en español del streamer). |
| **Puerto de proveedor (`SubtitleProvider`)** | Interfaz interna de la extensión que abstrae cómo se obtienen cues para una ventana, permitiendo intercambiar Arquitectura A (servicio local), B (navegador WebGPU) y C (API cloud). |
| **Servicio local companion (Arquitectura A)** | Proceso ligero ejecutado en `127.0.0.1` en la máquina del usuario que realiza extracción `Audio_Only`, transcripción multilingüe, filtrado y traducción en GPU. |
| **Fallback B** | Proveedor ejecutado íntegramente en el navegador (WebGPU/ONNX, en un Offscreen Document) que se activa cuando el servicio local A es inalcanzable, o siempre si el usuario elige el motor del navegador. |
| **Overlay sincronizado** | Capa visual inyectada dentro del contenedor del reproductor web de Twitch que actualiza los cues visibles según `video.currentTime`, incluso en pantalla completa. |
