# 0005. Propiedad separada de datos y audio temporal efímero

- Status: accepted
- Date: 2026-12-11

## Context and drivers

El sistema gestiona tres tipos de datos con ciclos de vida distintos: preferencias de interfaz del usuario, caché de subtítulos traducidos y fragmentos temporales de audio descargados para inferencia (`constraint:architecture.data`, `scenario:windowed-fast-start`, `scenario:graceful-degradation`). Sin un propietario único por dato, surgen inconsistencias entre extensión y servicio y acumulación indefinida de archivos de audio en disco.

## Options considered

1. Propiedad única por componente y audio estrictamente efímero: la extensión es la única propietaria de las preferencias del usuario; el servicio local es el único propietario de la caché persistente de subtítulos indexada por `(vod_id, source_lang, target_lang, filter_mode, window_index)` y elimina cada fragmento temporal de audio inmediatamente al finalizar (con éxito o error) el procesamiento de su ventana. Coste: la extensión consulta las ventanas al servicio cuando necesita subtítulos en lugar de replicar toda la caché.
2. Caché sin persistencia en disco (solo memoria): evita gestionar archivos en disco, pero pierde todo el trabajo al reiniciar el servicio o cerrar el navegador.
3. Replicar la caché completa de subtítulos en almacenamiento persistente de la extensión desde el MVP: duplica la fuente de verdad y exige sincronización entre dos almacenes antes de que exista el proveedor en navegador (B).

## Decision

Asignar un único propietario a cada categoría de datos: la extensión posee y persiste únicamente las preferencias de configuración del usuario; el servicio local posee y persiste la caché regenerable de subtítulos por clave de ventana e idiomas en el directorio de caché del usuario con política de expiración o cuota, y trata todos los fragmentos de audio extraídos como artefactos temporales efímeros que se eliminan de forma garantizada al terminar el procesamiento de cada ventana, incluso ante fallos.

## Consequences

- Más fácil: razonar sobre el estado sin conflictos de sincronización; mantener un consumo de disco acotado y predecible; omitir mecanismos de backup ya que la caché es regenerable y las preferencias son mínimas.
- Más difícil: cuando se incorpore el proveedor de respaldo en navegador (B), dicho proveedor gestionará su propia caché local en el navegador bajo el mismo modelo de clave de ventana.
- Prohibido: conservar fragmentos de audio descargados en disco después de concluir o abortar la inferencia de una ventana, o escribir preferencias del usuario desde el servicio local.

## Fitness function

Pruebas de integración que verifiquen que la caché devuelve aciertos para la misma clave `(vod_id, idiomas, modo, ventana)` tras reiniciar el servicio y que el directorio temporal queda vacío tanto tras un procesamiento exitoso como tras un error forzado de transcripción.

## Review trigger

Reabrir cuando se implemente el proveedor en navegador (Arquitectura B) para definir la cuota y política de evicción de la caché en almacenamiento del navegador, o si se añade exportación/importación persistente de subtítulos editados por el usuario.
