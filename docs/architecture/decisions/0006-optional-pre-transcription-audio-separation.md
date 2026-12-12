# 0006. Separación de audio opcional antes de la transcripción

- Status: accepted
- Date: 2026-12-12
- Amends: [0003](0003-multilingual-transcribe-then-filter-and-translate.md)

## Context and drivers

En las watch-parties la pista `Audio_Only` mezcla al streamer, el vídeo que reproduce y, a menudo, música alta de evento. El filtro híbrido por idioma (audio + texto) recupera la mayoría de frases perdidas, pero no puede rescatar la voz del idioma origen cuando la música la tapa o cuando el streamer habla exactamente encima (`scenario:language-filter-sync`). La ADR 0003 prevé reabrirse «si se decide añadir separación previa de voces solapadas».

## Options considered

1. Etapa opcional de separación antes del VAD y de Whisper, desactivada por defecto: aislar la voz frente a música/efectos (Demucs `htdemucs`, MIT) y/o separar la mezcla en dos pistas de hablante (ClearerVoice `MossFormer2_SS_16K`, Apache-2.0), transcribir cada pista y fusionar los segmentos por tiempo. Coste: `torch` y ~0,7 GB de VRAM; en una RTX 4080 se midieron ~0,4 s (voz), ~2,2 s (hablantes) y ~2,6 s (ambas) por ventana de 34 s, más una pasada de Whisper adicional por pista.
2. Separación siempre activa: penaliza a todos los usuarios con dependencias pesadas y latencia aunque su contenido no tenga solapamientos.
3. No separar: deja sin solución la voz tapada por música o por el streamer.

## Decision

Añadir una etapa de separación opcional, seleccionada con `VST_SEPARATION=off|vocals|speakers|vocals+speakers` (por defecto `off`) e instalada con el extra `separation` del servicio. Con `vocals` la ventana se reduce a la pista vocal de Demucs; con `speakers` se divide en dos pistas de MossFormer2 que se transcriben por separado; `vocals+speakers` encadena ambas. Los segmentos de todas las pistas pasan por el mismo filtro de idioma y la deduplicación de cues existente elimina los duplicados entre pistas. Cualquier fallo de separación (extra ausente, falta de VRAM, error de carga) procesa el audio original y registra un único aviso estructurado por etapa. Los modos distintos de `off` forman parte del `pipeline_id`; `off` conserva el identificador anterior y su caché.

## Consequences

- Más fácil: rescatar voz del idioma origen bajo música alta o con el streamer hablando encima, sin cambiar el contrato `/v1` ni el orden transcribir → filtrar → traducir de la ADR 0003.
- Más difícil: el modo `speakers` duplica el trabajo de Whisper por ventana; MossFormer2 separa en tramos cortos y puede intercambiar hablantes entre pistas, lo que es aceptable porque el filtro de idioma evalúa cada segmento por separado; con más de dos voces simultáneas aparecen artefactos.
- Prohibido: activar la separación por defecto o hacer que un fallo de separación haga fallar la ventana.

## Fitness function

Pruebas unitarias del separador (encadenado de etapas, recurso al audio original con un único aviso, desactivación de una etapa no instalable), del transcriptor (cada pista se transcribe y los segmentos se fusionan por tiempo) y de la configuración (`VST_SEPARATION` válido/ inválido, `pipeline_id` distinto por modo e idéntico al anterior con `off`).

## Review trigger

Reabrir si un único modelo de reconocimiento de voz resuelve de forma fiable hablantes solapados, si el coste por ventana deja de caber en el margen de la planificación adelantada, o si alguna licencia de los modelos cambia.
