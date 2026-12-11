# 0001. Arquitectura desacoplada de extensión y puerto de proveedor intercambiable

- Status: accepted
- Date: 2026-12-11

## Context and drivers

El producto debe ofrecer subtítulos traducidos en el MVP con coste cero, máxima calidad de separación de idiomas en GPU local y sin enviar audio a terceros (`constraint:business.constraints`), pero con una ruta clara para incorporar después un respaldo autocontenido en el propio navegador cuando el servicio local no esté disponible y, eventualmente, proveedores remotos (`scenario:provider-swappability`, `scenario:graceful-degradation`). El equipo es un único desarrollador senior (`constraint:team.shape`), por lo que la separación debe ser mínima y sin infraestructura distribuida innecesaria.

## Options considered

1. Dos componentes desacoplados con un puerto de proveedor en la extensión: la extensión gestiona detección de VOD, preferencias, planificación de ventanas y overlay del reproductor a través de una interfaz estable de proveedor; en el MVP la implementa un servicio local companion (Arquitectura A), dejando preparado el reemplazo o respaldo con ejecución en navegador (B) y futuros proveedores remotos (C). Coste: define y mantiene un puerto interno y un contrato HTTP local.
2. Ejecución 100% dentro del navegador desde el MVP: evita instalar un servicio local, pero penaliza la precisión de detección multilingüe, exige modelos pesados en memoria del navegador y depende de soporte de aceleración gráfica en el navegador desde el primer día.
3. Extensión acoplada directamente al servicio local sin puerto de proveedor: ligeramente más rápida de prototipar hoy, pero obliga a reescribir el flujo de reproducción y planificación cuando se añada el respaldo en navegador.

## Decision

Dividir el sistema en dos componentes con responsabilidades estrictas: una extensión de navegador que posee la interfaz de usuario, el planificador de ventanas temporales y el renderizado del overlay sincronizado, desacoplada mediante un puerto interno de proveedor de subtítulos; y un servicio local companion que implementa dicho puerto en el MVP para realizar la obtención de audio, la transcripción multilingüe, el filtrado de idioma y la traducción. La selección de proveedor consultará la disponibilidad del proveedor local y quedará preparada para activar proveedores de respaldo sin modificar el reproductor ni el planificador.

## Consequences

- Más fácil: añadir el proveedor de respaldo en el navegador (B) o un proveedor remoto (C) como nuevos adaptadores del puerto; probar el overlay y el planificador en aislamiento con dobles de prueba; aprovechar toda la capacidad de cómputo local en el MVP.
- Más difícil: el usuario del MVP debe ejecutar un servicio local en su máquina junto a la extensión; requiere mantener compatibilidad del contrato entre extensión y servicio.
- Prohibido: acoplar el renderizador del overlay o el planificador de ventanas a detalles de transporte HTTP, endpoints concretos o modelos de inferencia del servicio local.

## Fitness function

Revisión estructural y pruebas de contrato que verifiquen que los módulos de overlay y planificación dependen exclusivamente de la interfaz de proveedor y funcionan con un proveedor doble en memoria sin llamadas de red.

## Review trigger

Reabrir si la ejecución dentro del navegador alcanza paridad de precisión y rendimiento en audio multilingüe sin penalización relevante de memoria, haciendo innecesario mantener un servicio companion local.
