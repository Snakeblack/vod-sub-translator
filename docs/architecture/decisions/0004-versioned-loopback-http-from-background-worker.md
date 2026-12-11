# 0004. Contrato HTTP versionado sobre loopback desde el worker en segundo plano con fronteras estrictas

- Status: accepted
- Date: 2026-12-11

## Context and drivers

La extensión debe comunicarse con el servicio local desde navegadores con protecciones estrictas frente a peticiones de red privada y contenido mixto (`constraint:business.constraints`, `scenario:graceful-degradation`), mantener evolución segura del contrato (`constraint:delivery.versioning`) y evitar que sitios web maliciosos abiertos en otras pestañas abusen del servicio local o inyecten URLs arbitrarias al extractor de audio (`constraint:architecture.trust`).

## Options considered

1. API HTTP + JSON versionada en ruta (`/v1/...`) ligada exclusivamente a loopback (`127.0.0.1`), invocada solo desde el worker en segundo plano de la extensión, con endpoint de salud (`/v1/health`), validación estricta de `Origin`, cabecera personalizada o token local opcional y aceptación exclusiva de identificadores numéricos de VOD (nunca URLs arbitrarias ni ejecución vía intérprete de comandos). Coste: el worker en segundo plano debe reenviar resultados al script de contenido.
2. Peticiones HTTP directas desde el script inyectado en la página del VOD hacia `127.0.0.1`: simplifica el paso de mensajes, pero choca con bloqueos de red privada, contenido mixto y escudos del navegador.
3. Mensajería nativa del navegador sin puerto local: elimina la superficie HTTP local, pero obliga a registrar manifiestos nativos específicos por navegador y sistema operativo, dificultando el desarrollo y la compatibilidad simultánea entre navegadores basados en el mismo motor.
4. Conexión WebSocket persistente desde el worker en segundo plano: añade complejidad de reconexión frente al ciclo de suspensión automático de los workers de extensiones modernas.

## Decision

Exponer el servicio local únicamente sobre la interfaz loopback (`127.0.0.1`) mediante un contrato HTTP + JSON versionado (`/v1/...`) que incluya comprobación de salud y versión de contrato (`/v1/health`). Toda comunicación con el servicio local partirá exclusivamente del worker en segundo plano de la extensión. El servicio validará la cabecera `Origin` (sin CORS abierto a orígenes web arbitrarios), exigirá una cabecera propia de protocolo (y soportará token local opcional), aceptará únicamente identificadores numéricos de VOD para construir internamente la referencia pública del recurso, invocará herramientas externas sin intérprete de comandos y nunca solicitará ni leerá cookies ni credenciales de sesión del navegador.

## Consequences

- Más fácil: evitar bloqueos de red privada y escudos en navegadores estrictos; detectar en `/v1/health` cuándo el servicio local no responde para degradar limpiamente o activar el futuro respaldo B; prevenir abuso CSRF/SSRF desde pestañas arbitrarias y evolucionar el contrato sin rupturas silenciosas.
- Más difícil: requiere coordinar mensajería interna entre el script del reproductor, el popup y el worker en segundo plano, además de validar el origen de extensión en desarrollo.
- Prohibido: enlazar el servicio a `0.0.0.0`, habilitar `Access-Control-Allow-Origin: *`, aceptar URLs libres como entrada del extractor, ejecutar subprocesos con shell habilitado o llamar al servicio local directamente desde el contexto de la página del VOD.

## Fitness function

Pruebas de integración del contrato HTTP que comprueben rechazo de `Origin` no permitido, rechazo de identificadores de VOD no numéricos o con caracteres especiales, respuesta estructurada en `/v1/health` con `api_version` y ausencia de llamadas directas a `127.0.0.1` desde el script de contenido.

## Review trigger

Reabrir si el soporte multiusuario o de plataformas distintas a VODs públicos requiere un esquema de autenticación dedicado o si un cambio mayor del contrato exige introducir `/v2`.
