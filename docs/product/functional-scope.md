# Alcance Funcional — vod-sub-translator

<!-- ospec:section scope.actors -->
## Actores y sistemas externos

| Actor / Sistema | Rol | Interacción principal |
| :--- | :--- | :--- |
| Espectador de Twitch | Actor humano principal | Abre un VOD de Twitch en Brave/Chrome, activa la extensión, elige idiomas y navega por la línea temporal. |
| Reproductor web de Twitch | Sistema externo | Expone el elemento `<video>` (`currentTime`, contenedor de pantalla completa) y la pista pública `Audio_Only` HLS del VOD. |
| Entorno local con GPU (Linux) | Sistema externo de ejecución | Ejecuta el servicio local companion (Arquitectura A) con inferencia de transcripción y traducción sobre GPU NVIDIA. |

<!-- ospec:section scope.capabilities -->
## Capacidades del MVP

1. **Detección y control sobre VODs de Twitch**: detectar páginas `/videos/<vod_id>`, permitir activar/desactivar la traducción desde el popup y guardar las preferencias en la extensión.
2. **Selección de idiomas y filtrado estricto**: elegir idioma origen (ej. `en`), idioma destino (ej. `es`) y activar el modo **solo idioma origen** para descartar segmentos de otros idiomas.
3. **Procesamiento por ventanas adelantadas (*look-ahead*) con caché**: solicitar ventanas cortas de audio alrededor de `video.currentTime`, extraer únicamente la pista `Audio_Only` del tramo, transcribir en modo multilingüe, filtrar por idioma origen, traducir y cachear en disco.
4. **Resincronización ante saltos (*seek*)**: cancelar o despriorizar ventanas obsoletas cuando el espectador salta a otro minuto y solicitar inmediatamente la nueva ventana activa.
5. **Overlay sincronizado en el reproductor**: renderizar los subtítulos dentro del contenedor del reproductor de Twitch alineados con `video.currentTime`, funcionando tanto en vista normal/teatro como en pantalla completa.
6. **Diagnóstico y degradación limpia**: comprobar `/v1/health`, mostrar en el popup si el servicio local está conectado, el dispositivo de cómputo activo (GPU/CPU) y el último error sin interferir con la reproducción de Twitch.

<!-- ospec:section scope.journeys -->
## Recorridos clave

### Recorrido 1 — Ver un VOD multilingüe desde un minuto cualquiera
1. El espectador abre un VOD público de Twitch (ej. una retransmisión en español viendo un evento en inglés) en Brave o Chrome.
2. Abre el popup de la extensión, verifica que el servicio local aparece conectado y selecciona `en → es` con el modo *solo idioma origen* activo.
3. La extensión envía la ventana actual y la siguiente ventana adelantada al servicio local vía background worker.
4. El servicio local extrae solo el tramo `Audio_Only`, transcribe en modo multilingüe, descarta los tramos en español, traduce los tramos en inglés y devuelve los cues con timestamps relativos al VOD.
5. El overlay muestra los subtítulos traducidos sincronizados con `video.currentTime`; durante los comentarios puramente en español la pantalla permanece limpia.

### Recorrido 2 — Saltar a otro punto del VOD y volver atrás
1. El espectador salta en la barra temporal de `00:15:00` a `02:30:00`.
2. El planificador de la extensión descarta la cola anterior y pide inmediatamente la ventana de `02:30:00`.
3. Más tarde retrocede a `02:30:10`; el servicio local responde desde la caché en disco sin volver a descargar ni transcribir.

### Recorrido 3 — Servicio local apagado o error puntual
1. El espectador abre Twitch con el servicio local detenido.
2. Con el motor en modo automático y WebGPU disponible, el motor del navegador (Arquitectura B) toma el relevo y el popup lo muestra como motor activo; sin WebGPU, o con el modo solo servicio local, el popup informa estado desconectado.
3. El reproductor de Twitch funciona con normalidad sin errores en pantalla ni bloqueos.

## Primer slice (Walking Skeleton)

El primer corte vertical entregará el esqueleto completo extremo a extremo sobre un VOD de Twitch sin esperar a todo el pulido de producción:
- Servicio local mínimo con `GET /v1/health` y `POST /v1/windows` validando `vod_id` numérico, `Origin` y contrato `/v1`, devolviendo cues estructurados (primero con pipeline mínimo verificable o fixture controlado y pruebas de contrato).
- Extensión MV3 con puerto `SubtitleProvider`, adaptador HTTP local en el background worker, popup mínimo de estado/idiomas y overlay sincronizado dentro del contenedor `<video>` de Twitch.

<!-- ospec:section scope.exclusions -->
## Exclusiones explícitas del MVP

- **Fallback en navegador (Arquitectura B — WebGPU/ONNX)**: fuera del MVP; entregado después en la fase 5 del roadmap (ADR 0007).
- **Proveedores cloud de pago (Arquitectura C)**: fuera del MVP.
- **Directos de Twitch en vivo** (sin línea temporal seekable HLS VOD).
- **Otras plataformas de vídeo** (YouTube, Vimeo, reproductores genéricos).
- **Separación de voces solapadas**: si el streamer habla exactamente encima del audio en inglés en la misma pista mezclada, la pérdida parcial de la voz en segundo plano se acepta como limitación física en el MVP.
- **VODs privados o solo-suscriptores**: la extensión y el servicio no extraen ni transmiten cookies ni tokens de sesión de Twitch.
- **Exportación de archivos `.srt`**, edición de subtítulos y sincronización de cuentas en la nube.
