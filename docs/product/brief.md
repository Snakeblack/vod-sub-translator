# Product Brief — vod-sub-translator

<!-- ospec:section brief.problem -->
## Problema

Al ver VODs largos de Twitch donde un creador reacciona en su idioma (por ejemplo, español) a un vídeo o evento en otro idioma (por ejemplo, una gala en inglés), el reproductor de Twitch no ofrece subtítulos traducidos selectivos. Las soluciones existentes obligan a descargar gigabytes de vídeo, generar `.srt` fuera del navegador o usar subtítulos instantáneos con retraso que también ensucian la pantalla traduciendo o transcribiendo el comentario del streamer.

`vod-sub-translator` resuelve esto en el MVP permitiendo ver **VODs públicos de Twitch directamente en el reproductor web** con subtítulos sincronizados traducidos **únicamente del idioma origen elegido al idioma destino**, descartando los tramos hablados en otros idiomas. El diseño deja abierta la evolución hacia directos en vivo y otras plataformas de vídeo tras el MVP.

<!-- ospec:section brief.users -->
## Usuarios objetivo

- **Espectador de VODs de Twitch (Brave / Chrome)** que consume retransmisiones multilingües o en otro idioma y quiere subtítulos traducidos limpios sobre el reproductor oficial sin salir del navegador.
- **Autor / mantenedor individual (perfil senior)** que opera el servicio local en Linux con GPU NVIDIA en el MVP y evolucionará la extensión para que otros usuarios puedan usarla con fallback en navegador (B) sin instalación local obligatoria.

<!-- ospec:section brief.goals -->
## Objetivos y criterios de éxito del MVP

| Objetivo | Criterio verificable de éxito |
| :--- | :--- |
| Subtitulado transparente sobre el reproductor web | Abrir un VOD largo de Twitch en Brave/Chrome, elegir idioma origen y destino (ej. `en → es`) y ver subtítulos sincronizados con `video.currentTime`, incluida la pantalla completa. |
| Filtrado selectivo por idioma origen | Omitir los tramos donde solo se habla otro idioma (ej. los streamers comentando en español) y traducir únicamente los segmentos detectados en el idioma origen. |
| Arranque por ventanas sin descargar el vídeo entero | Extraer únicamente tramos acotados de la pista `Audio_Only` por delante de la posición actual, reutilizando caché local y resincronizando al saltar en la barra temporal. |
| Coste cero y privacidad local en el MVP | Operar 100% en local en Linux con GPU NVIDIA sin enviar audio ni credenciales a servicios de terceros. |
| Evolución preparada (A → B → C) | Mantener el proveedor de subtítulos desacoplado en la extensión para añadir fallback en navegador (Arquitectura B) y posibles APIs en la nube (Arquitectura C) sin reescribir reproductor ni UI. |

## No-objetivos del MVP

- Proveedor en navegador con WebGPU/ONNX (Arquitectura B — planificado como hito posterior de fallback).
- Proveedores de pago o APIs en la nube (Arquitectura C — fuera del MVP).
- Directos de Twitch en vivo y otras plataformas como YouTube (posibles tras validar el MVP en VODs de Twitch).
- Separación de fuentes de audio / diarización para voces exactamente solapadas (limitación conocida del audio mezclado en una sola pista).
- Soporte de VODs privados o solo-suscriptores que requieran leer cookies o tokens de sesión de Twitch.
- Exportación de archivos `.srt` o servicios compartidos multiusuario.
