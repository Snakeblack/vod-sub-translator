# Roadmap — vod-sub-translator

## Fases del producto

| Fase | Objetivo | Entregable verificable |
| :--- | :--- | :--- |
| 1. Walking skeleton: contrato /v1, puerto de proveedor y overlay en Twitch | Validar extremo a extremo la comunicación segura extensión ↔ servicio local y el overlay sincronizado en el reproductor de Twitch (incl. pantalla completa). | Monorepo base (`extension/` + `service/`), `GET /v1/health`, `POST /v1/windows` con validación de `Origin` y `vod_id`, puerto `SubtitleProvider`, popup de estado y overlay sincronizado a `video.currentTime`. |
| 2. Extracción acotada Audio_Only por ventanas y caché local | Sustituir la respuesta base por extracción real del tramo `Audio_Only` del VOD con limpieza garantizada de temporales y caché en disco. | Extractor `yt-dlp`/`ffmpeg` (`shell=False`) por ventana alineada, caché persistente por `(vod_id, idiomas, modo, ventana)` y logs estructurados con tiempos por fase. |
| 3. Pipeline multilingüe en GPU: transcripción, filtrado de idioma y traducción | Transcribir en modo multilingüe sobre GPU NVIDIA, descartar segmentos fuera del idioma origen y traducir al idioma destino preservando timestamps. | Integración de `faster-whisper` + filtro determinista por `source_lang` + traductor neuronal local (`OPUS-MT` / configuración de pares) con deduplicación en fronteras de ventana. |
| 4. Planificador look-ahead, manejo de saltos y cierre de MVP | Ofrecer experiencia fluida en VODs largos de varias horas con recuperación al saltar, degradación limpia y operación transparente en segundo plano. | Cola *look-ahead* con cancelación ante *seek*, controles completos en popup (idiomas, modo solo idioma origen, diagnóstico de errores), unidad opcional `systemd --user` y verificación manual sobre VOD multilingüe real. |
| 5. Proveedor de respaldo en navegador (Arquitectura B — WebGPU/ONNX) | Permitir que la extensión funcione sin servicio local cuando `/v1/health` no responda o en equipos sin instalación companion. | Adaptador `BrowserWebGPUProvider` tras `SubtitleProvider`, descarga/caché de modelos en el navegador, caché de ventanas en IndexedDB y selector/fallback automático A → B. |
| 6. Empaquetado para distribución y extensiones futuras (tienda, directos, otras plataformas, C) | Preparar distribución externa y evaluar ampliaciones fuera del MVP inicial. | Auditoría formal de licencias de modelos, empaquetado `.zip` / Chrome Web Store, evaluación de captura en vivo para directos, otras plataformas y proveedor cloud opcional (Arquitectura C). |

## Decisiones diferidas

| Decisión | Propietario | Último momento responsable |
| :--- | :--- | :--- |
| Selección definitiva de pesos de traducción multilingüe para pares distintos a `en→es` y política comercial frente a CC-BY-NC-4.0 | Autor del proyecto | Antes de la fase 6 (empaquetado en tienda o distribución comercial). |
| Estrategia de captura de audio y modelos cuantizados del fallback en navegador (Arquitectura B: WebGPU + Offscreen Document vs tabCapture) | Autor del proyecto | Al abrir la fase 5 (tras validar el MVP con Arquitectura A). |
| Diseño de almacenamiento de API keys y selección de proveedores cloud (Arquitectura C) | Autor del proyecto | Después de validar demanda tras las fases 4 y 5 (fuera del MVP). |
| Soporte de directos de Twitch en vivo y otras plataformas (YouTube, etc.) | Autor del proyecto | Tras completar y validar la fase 4 sobre VODs de Twitch. |
| Exportación de archivos `.srt` y personalización avanzada de tipografía/posición del overlay | Autor del proyecto | Después de la fase 4, según uso real del MVP. |
| Separación de voces solapadas (source separation / diarización) | Autor del proyecto | Solo si las pruebas reales en la fase 4 muestran pérdida inaceptable en watch-parties. |
