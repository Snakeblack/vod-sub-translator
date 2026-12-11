# 0002. Procesamiento bajo demanda por ventanas adelantadas de solo audio

- Status: accepted
- Date: 2026-12-11

## Context and drivers

Los VODs objetivo suelen durar varias horas (`scenario:windowed-fast-start`) y el espectador espera ver subtítulos sincronizados poco después de activar la función y al saltar a cualquier punto de la línea temporal (`scenario:language-filter-sync`). Descargar el archivo completo de vídeo desperdicia gigabytes de ancho de banda y retrasa el arranque, mientras que capturar el audio reproducido en tiempo real introduce un retraso inevitable respecto a la voz.

## Options considered

1. Procesamiento bajo demanda por ventanas adelantadas (*look-ahead*) sobre la pista de solo audio con caché persistente por ventana: solicita intervalos acotados y alineados alrededor de la posición actual y las siguientes ventanas, priorizando la nueva posición ante saltos y reutilizando resultados cacheados. Coste: requiere gestionar alineación de límites entre ventanas, cancelación/priorización al saltar y caché indexada.
2. Descarga y procesamiento del VOD completo antes de mostrar subtítulos: simplifica la sincronización una vez terminado, pero bloquea al espectador durante minutos antes de ver el primer subtítulo y procesa horas que quizá no vea.
3. Captura en vivo del audio reproducido en la pestaña: funciona con cualquier reproductor o directo, pero impone una latencia constante de varios segundos y pierde contexto futuro de la frase, rompiendo la sincronización exacta en VODs.

## Decision

Procesar cada VOD bajo demanda en ventanas temporales fijas y alineadas extraídas únicamente de la pista de solo audio. El planificador solicitará la ventana activa y un horizonte corto de ventanas adelantadas, cancelará o despriorizará solicitudes obsoletas cuando el espectador salte en la línea temporal y consultará primero una caché persistente indexada por identificador de VOD, par de idiomas y ventana antes de ejecutar inferencia.

## Consequences

- Más fácil: comenzar a mostrar subtítulos en segundos sobre VODs de varias horas; evitar descargar pistas de vídeo; responder de forma instantánea al retroceder sobre tramos ya vistos; resincronizar con rapidez tras saltos.
- Más difícil: gestionar frases que cruzan la frontera entre dos ventanas consecutivas (requiere solapamiento controlado o deduplicación de cues en los bordes) y coordinar concurrencia para no saturar la GPU con ventanas obsoletas.
- Prohibido: descargar la pista completa de vídeo del VOD o bloquear la entrega del primer subtítulo hasta completar el procesamiento del VOD entero.

## Fitness function

Pruebas de integración sobre ventanas acotadas que verifiquen que solo se extrae el tramo de solo audio correspondiente a la ventana solicitada, que una segunda consulta a la misma clave se resuelve desde caché sin reejecutar inferencia y que un salto de posición prioriza la nueva ventana.

## Review trigger

Reabrir si la plataforma de VOD restringe el acceso por rangos a la pista de solo audio o cuando se añada soporte a emisiones en directo (donde no existe ventana futura y deberá convivir un modo de captura en vivo).
