# Technical Baseline — vod-sub-translator

## Context and boundaries

`vod-sub-translator` es un monorepo compuesto por una extensión de navegador Chromium (Brave/Chrome, Manifest V3) y un servicio local companion en Linux (Arquitectura A en el MVP). Su frontera cubre únicamente la lectura de la línea temporal y el contenedor `<video>` de **VODs públicos de Twitch** (`/videos/<vod_id>`) para mostrar subtítulos traducidos selectivos de un idioma origen a un idioma destino.

- **Actores**: espectador de VODs de Twitch en Brave/Chrome; mantenedor individual (perfil senior).
- **Sistemas externos**: reproductor web de Twitch (DOM + pista pública HLS `Audio_Only`), runtime local Linux con GPU NVIDIA (`CUDA`), herramientas CLI locales de resolución/extracción de audio.
- **Fuera de alcance en el MVP**: fallback en navegador WebGPU/ONNX (Arquitectura B, hito posterior), proveedores cloud de pago (Arquitectura C), directos de Twitch en vivo, otras plataformas de vídeo, separación de voces solapadas, VODs solo-suscriptores/privados y exportación de `.srt`.

## Components and data

| Componente | Responsabilidad | Datos que posee | Quién puede escribirlos |
| :--- | :--- | :--- | :--- |
| **Extensión — Content Script (`extension/src/content/`)** | Detectar VOD de Twitch (`/videos/<id>`), leer `video.currentTime` y eventos de *seek*, gestionar el overlay sincronizado dentro del contenedor del reproductor (incl. pantalla completa). | Estado efímero en memoria de cues activos para la pestaña actual. | Solo el Content Script. |
| **Extensión — Planificador y Puerto de Proveedor (`extension/src/core/`)** | Calcular ventanas alineadas (*look-ahead*), priorizar/cancelar al saltar y abstraer el origen de cues tras `SubtitleProvider` (A en MVP; B y C futuros). | Cola en memoria de ventanas pendientes y estado de sesión por pestaña. | Solo el núcleo de la extensión. |
| **Extensión — Background Service Worker (`extension/src/background/`)** | Ejecutar todas las llamadas HTTP hacia `127.0.0.1` (`LocalServiceProvider`), comprobar `/v1/health` y enrutar mensajes entre popup y content script (evitando bloqueos de Brave Shields/PNA). | Preferencias de usuario persistidas en `chrome.storage.local` (idiomas, modo solo idioma origen, endpoint local, token opcional). | Solo la extensión (popup / background). |
| **Extensión — Popup UI (`extension/src/popup/`)** | Activar/desactivar traducción, elegir idioma origen/destino, modo solo idioma origen y mostrar diagnóstico (conexión, GPU/CPU, último error). | Ningún dato propio (lee/escribe preferencias en `chrome.storage.local`). | Solo vía capa de preferencias de la extensión. |
| **Servicio local — API HTTP `/v1` (`service/src/vod_sub_service/api/`)** | Exponer `GET /v1/health` y `POST /v1/windows` en `127.0.0.1`, validar `Origin`, cabecera propia/token opcional y `vod_id` numérico, emitir logs estructurados. | Ningún estado persistente propio. | N/A. |
| **Servicio local — Extractor Audio_Only (`service/src/vod_sub_service/audio/`)** | Resolver y extraer únicamente el tramo temporal `Audio_Only` del VOD público sin intérprete de comandos (`shell=False`). | Fragmentos temporales efímeros de audio (eliminados siempre al concluir o fallar la ventana). | Solo el extractor (ciclo de vida estricto por ventana). |
| **Servicio local — Pipeline STT + Filtro + Traducción (`service/src/vod_sub_service/pipeline/`)** | Transcribir en modo multilingüe por segmento, filtrar estrictamente por `source_lang` si aplica y traducir al `target_lang` preservando timestamps. | Modelos locales descargados en caché de modelos del sistema; resultados transitorios en memoria. | Solo el pipeline. |
| **Servicio local — Caché de Subtítulos (`service/src/vod_sub_service/cache/`)** | Persistir y consultar cues traducidos por `(vod_id, source_lang, target_lang, filter_mode, window_index)` con límite/expiración en `~/.cache/vod-sub-translator/`. | Ficheros/índice JSON o SQLite de caché regenerable de subtítulos en disco local. | Solo el servicio local. |

## Integrations

| Dependencia / Integración | Propietario | Protocolo / Interfaz | Modo de fallo y mitigación |
| :--- | :--- | :--- | :--- |
| Extensión Background → Servicio local A | Propio (monorepo) | HTTP + JSON versionado (`/v1/health`, `/v1/windows`) en `127.0.0.1` con `Origin` restringido y cabecera de protocolo (`X-VST-Client` + token opcional). | Servicio apagado, puerto ocupado o timeout: el background informa estado desconectado al popup, el overlay queda limpio sin bloquear Twitch y queda preparado el salto al fallback B. |
| Extensión Content Script ↔ Reproductor web de Twitch | Externo (Twitch) | DOM (`<video>`, contenedor de pantalla completa) y URL `/videos/<vod_id>`. | Cambios de selectores DOM de Twitch: aislar la detección en un adaptador dedicado con fallback al elemento `<video>` y degradación silenciosa. |
| Servicio local → Stream público `Audio_Only` de Twitch | Externo (Twitch, vía `yt-dlp` + `ffmpeg`) | Subprocesos locales (`shell=False`) sobre `https://www.twitch.tv/videos/<vod_id>` con rangos de ventana. | VOD borrado, privado/solo-subs, cambio de extractor o caída de red: error tipado (`404`/`403`/`502`), limpieza garantizada de temporales y mensaje claro en el popup. |
| Servicio local → GPU NVIDIA (CUDA) | Entorno local del usuario | Runtime CUDA / CTranslate2 local. | GPU ausente o sin VRAM suficiente: informar dispositivo efectivo en `/v1/health`, permitir degradación controlada a CPU o rechazo explícito con diagnóstico en logs y popup. |

## Quality scenarios

| ID | Atributo | Estímulo | Respuesta esperada | Medida | Prioridad |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `language-filter-sync` | Precisión y sincronización | Espectador reproduce un VOD multilingüe o salta a otro minuto con modo solo idioma origen activo. | Solo se muestran cues traducidos del idioma origen alineados con `video.currentTime` (incl. pantalla completa) y se prioriza la nueva ventana tras el salto. | Sin métrica numérica fijada (verificación funcional y pruebas unitarias/manuales). | 1 (Alta) |
| `windowed-fast-start` | Eficiencia y tiempo de arranque | Espectador activa subtítulos en un VOD de varias horas sin caché previa. | Se descarga y procesa únicamente el audio de las ventanas alrededor de `currentTime` (sin vídeo ni VOD completo) y la caché acelera retrocesos. | Sin métrica numérica fijada (verificación por pruebas de integración y tiempos en logs). | 2 (Alta) |
| `provider-swappability` | Modificabilidad | Se añade el proveedor en navegador (B) o cloud (C) tras el MVP. | La extensión cambia o activa respaldo mediante `SubtitleProvider` y `/v1/health` sin tocar overlay ni planificador. | Sin métrica numérica fijada (verificación por pruebas de contrato y fronteras de módulo). | 3 (Media-Alta) |
| `graceful-degradation` | Resiliencia | El servicio local está caído, responde error 5xx o expira el timeout de una ventana. | Twitch sigue reproduciendo sin bloqueo; popup muestra estado y último error; no quedan fragmentos temporales de audio en disco. | Sin métrica numérica fijada (verificación por pruebas de fallo simulado). | 4 (Media) |

## Constraints

| ID | Restricción | Fuente |
| :--- | :--- | :--- |
| `business.constraints` | Coste $0 y ejecución 100% local en el MVP (sin envío de audio a terceros); Brave/Chrome (MV3) en Linux con GPU NVIDIA; solo streams públicos de VOD. | Usuario (Ronda 1) |
| `team.shape` | Desarrollador individual senior (`size: solo`, `experience: senior`); mantener topología simple sin infraestructura externa. | Usuario (Ronda 2) |
| `architecture.trust` | Servicio ligado únicamente a `127.0.0.1`; validación estricta de `Origin` (sin CORS abierto); solo `vod_id` numérico (nunca URLs arbitrarias ni `shell=True`); cabecera custom y token opcional; cero acceso a cookies/credenciales de Twitch. | Usuario (Ronda 9) |
| `architecture.data` | Propiedad única por componente; audio temporal efímero; caché regenerable sin necesidad de backup (`operation.backup: n/a`). | Usuario (Rondas 4 y 8) |
| `technology.licenses` | Repositorio bajo licencia MIT; dependencias de código permisivas (MIT/Apache-2.0/BSD/Unlicense); revisión explícita de licencias de pesos de modelos antes de cualquier uso comercial o publicación en tienda. | Usuario (Ronda 7) |
| `delivery.versioning` | SemVer en monorepo + contrato HTTP versionado en ruta (`/v1/...`) con comprobación de `api_version` en `/v1/health`. | Usuario (Ronda 5) |

## Test strategy

Sin fijar porcentajes artificiales de cobertura, cada capa protege un riesgo concreto:

- **Pruebas unitarias (`Vitest` en extensión, `pytest` en servicio)**:
  - Reglas de cálculo de ventanas alineadas, horizonte *look-ahead*, cancelación/priorización tras *seek* y selección del cue activo en `currentTime`.
  - Lógica de filtrado multilingüe por idioma origen (incluyendo segmentos mixtos, baja confianza y silencios), preservación de timestamps y deduplicación en fronteras entre ventanas.
  - Validación de entradas (`vod_id` estrictamente numérico, rangos de ventana válidos, códigos de idioma) y política de claves de caché.
- **Pruebas de integración y contrato**:
  - Contrato HTTP `/v1/health` y `/v1/windows` (esquema JSON, `api_version`, rechazo de `Origin` no autorizado, rechazo de `vod_id` inválido, errores tipados ante fallos del extractor).
  - Contrato del puerto `SubtitleProvider` con un doble en memoria verificando que overlay y planificador operan sin acoplarse al transporte HTTP.
  - Ciclo de vida de caché persistente (acierto tras reinicio) y limpieza garantizada de archivos temporales de audio ante éxito y ante excepción.
- **Verificación de rendimiento y humo en entorno real**:
  - Medición manual y revisión de tiempos por fase en los logs estructurados (descarga `Audio_Only`, transcripción, filtrado, traducción) sobre un VOD multilingüe real de Twitch en Brave/Chrome (incluida pantalla completa y saltos en la barra).

## Technology record

| Elección | Implementa ADR | Alternativas evaluadas | Justificación (equipo, madurez, licencia, coste) | Fuente fechada |
| :--- | :--- | :--- | :--- | :--- |
| **TypeScript + Vite + Vitest (`pnpm`)** para la extensión MV3 (sin framework UI pesado) | `0001`, `0004` | TypeScript + React; JavaScript plano sin bundler. | Equipo individual senior con `node`/`pnpm` ya instalados; muy maduro, compilación rápida a MV3 y listo para futuro WebGPU/ONNX sin sobrecarga de React; licencias Apache-2.0 (TS) y MIT (Vite/Vitest); coste $0. | 2026-12-11 — Verificación local de runtimes y repositorios oficiales Vite/Vitest (MIT). |
| **Python 3.12 (`uv`) + FastAPI + Uvicorn + `pytest`** para el servicio local companion | `0001`, `0004`, `0005` | Servicio en Rust o Node.js con bindings FFI para inferencia; servidor stdlib `http.server`. | Ecosistema nativo de inferencia CUDA en Python; `uv` aísla Python 3.12 (compatible con ruedas CUDA frente al Python 3.14 del sistema); FastAPI ofrece validación estricta y OpenAPI; licencias PSF/MIT/BSD-3-Clause; coste $0. | 2026-12-11 — Verificación local (`uv 0.13.13`, `python3 3.14.10`) y licencia MIT de FastAPI. |
| **`yt-dlp` + `ffmpeg`** (invocados como subprocesos CLI con `shell=False`) | `0002`, `0004` | Parseo propio de HLS/GQL de Twitch desde la extensión MV3. | `yt-dlp` ya está instalado y resuelve de forma probada la pista `Audio_Only` de VODs públicos de Twitch; `ffmpeg` recorta audio con precisión de ventana; `yt-dlp` es Unlicense (dominio público) y `ffmpeg` se invoca como binario externo sin enlazar en el repo; coste $0. | 2026-12-11 — Verificación en el equipo (`yt-dlp`, `ffmpeg` sobre VOD Twitch) y licencia Unlicense de `yt-dlp`. |
| **`faster-whisper` sobre `CTranslate2`** (modelos Whisper `large-v3-turbo` / `large-v3` en CUDA) | `0003` | `openai-whisper` en PyTorch; `whisper.cpp`; modelos pequeños en WebGPU desde el MVP. | Muy alto rendimiento y bajo uso de VRAM en RTX 4080, soporta detección multilingüe por tramos y VAD integrado; licencias MIT (`faster-whisper`, `CTranslate2` y pesos Whisper); coste $0. | 2026-12-11 — Revisión de licencias MIT de `faster-whisper` y `CTranslate2`. |
| **Traductor neuronal local sobre `CTranslate2` / `transformers`**: `Helsinki-NLP/opus-mt-*` (principal en `en→es`) y `facebook/nllb-200-*` (opcional multilingüe no comercial) | `0003` | LLM local cuantizado 4-bit (más VRAM y menor velocidad por ventana); API externa (incumple coste $0/local del MVP). | Traducción rápida y determinista por lotes de cues en GPU sin agotar VRAM junto a Whisper; `Helsinki-NLP/opus-mt-en-es` tiene licencia **CC-BY-4.0** (permite uso comercial con atribución); `facebook/nllb-200-*` tiene licencia **CC-BY-NC-4.0** (solo uso no comercial — requiere revisión antes de cualquier uso comercial o empaquetado); coste $0. | 2026-12-11 — Revisión de licencias Hugging Face (`Helsinki-NLP/opus-mt-en-es` CC-BY-4.0 y `facebook/nllb-200-distilled-600M` CC-BY-NC-4.0). |
| **Separación de audio opcional** (extra `separation`): Demucs `htdemucs` (voz frente a música) y ClearerVoice `MossFormer2_SS_16K` (dos hablantes), sobre `torch` CUDA | `0006` | Modelos MDX/UVR (licencias mixtas); SpeechBrain SepFormer `whamr16k` (Apache-2.0, menor calidad); separación siempre activa. | Desactivada por defecto (`VST_SEPARATION=off`); ~0,7 GB de VRAM y ~0,4–2,6 s por ventana de 34 s medidos en RTX 4080; licencias MIT (`demucs` 4.1.0) y Apache-2.0 (`clearvoice` 0.1.2 y pesos `alibabasglab/MossFormer2_SS_16K`); `uv` resuelve solo para Linux porque `demucs` fija `torch<2.3` en macOS Intel; coste $0. | 2026-12-12 — Metadatos PyPI (`demucs` MIT, `clearvoice` Apache-2.0) y etiqueta de licencia Hugging Face de `MossFormer2_SS_16K`; medición local en RTX 4080. |
| **Servicio de usuario `systemd --user`** (opcional en Linux) | `0001`, `0004` | Contenedor Docker con NVIDIA Container Toolkit; binario autocontenido. | Operación transparente en segundo plano en Linux sin capas de contenedor ni passthrough adicional, con logs nativos en `journald`; coste $0. | 2026-12-11 — Entorno Linux local confirmado. |
