# 0003. Canalización en dos etapas: transcripción multilingüe, filtrado por idioma y traducción

- Status: accepted, amended by [0006](0006-optional-pre-transcription-audio-separation.md)
- Date: 2026-12-11

## Context and drivers

El caso de uso principal son retransmisiones donde el creador habla en un idioma (por ejemplo, español) mientras reproduce un vídeo en otro idioma (por ejemplo, inglés), y el espectador quiere subtítulos traducidos únicamente del idioma origen elegido (`scenario:language-filter-sync`). Forzar un único idioma en la transcripción corrompe los tramos hablados por el streamer o genera alucinaciones, y el modo de traducción directa de los modelos de reconocimiento de voz habituales solo traduce hacia inglés, no desde inglés hacia cualquier idioma destino.

## Options considered

1. Canalización en dos etapas con detección multilingüe por segmento: primero transcribir conservando el idioma detectado por segmento o subventana, luego filtrar estrictamente los segmentos cuyo idioma coincida con el idioma origen cuando el modo selectivo esté activo, y por último traducir únicamente el texto retenido al idioma destino preservando sus marcas temporales. Coste: mantiene dos modelos o pasos de inferencia (reconocimiento de voz + traducción de texto).
2. Forzar el idioma origen en el reconocimiento de voz: simplifica la invocación, pero intenta transcribir el habla del streamer como si fuera el idioma origen, ensuciando los subtítulos con texto sin sentido o traducciones indeseadas.
3. Usar la traducción integrada del modelo de reconocimiento de voz: solo traduce hacia inglés y no permite pares arbitrarios como inglés hacia español.

## Decision

Separar el procesamiento lingüístico en tres pasos secuenciales dentro del proveedor: reconocimiento de voz en modo multilingüe con detección de idioma por segmento, filtrado determinista que descarta los segmentos fuera del idioma origen configurado cuando el modo selectivo está activo, y traducción automática del texto retenido hacia el idioma destino conservando los tiempos de inicio y fin de cada cue.

## Consequences

- Más fácil: soportar cualquier par de idiomas origen → destino soportado por los modelos sin limitarse a traducir hacia inglés; evitar subtítulos basura durante comentarios del creador; probar y ajustar el umbral de filtrado de idioma de forma independiente a la traducción.
- Más difícil: gestionar memoria para cargar dos etapas de inferencia (o descargar/cargar según presupuesto de memoria) y asumir que cuando dos voces se solapan exactamente en la misma pista mezclada, la voz predominante puede ocultar parcialmente a la secundaria.
- Prohibido: forzar un único idioma fijo en el reconocimiento de voz cuando el modo de filtrado multilingüe esté activo o depender del modo de traducción directa hacia inglés para pares hacia otros idiomas.

## Fitness function

Pruebas unitarias con segmentos mixtos (idioma origen, idioma del streamer y silencios) que comprueben que el filtro retiene solo el idioma origen y que la etapa de traducción conserva intactas las marcas temporales y el orden de los cues.

## Review trigger

Reabrir si un único modelo local de voz-a-texto traducido soporta traducción directa multilingüe con filtrado por idioma de origen igual o superior y menor consumo de memoria, o si se decide añadir separación previa de voces solapadas.
