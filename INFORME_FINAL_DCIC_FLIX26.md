# Informe técnico final — DCIC-Flix26

**Proyecto:** Plataforma de catálogo cinematográfico, reseñas y recomendaciones  
**Asignatura:** Tópicos Avanzados de Desarrollo Web — UNS, 2026  
**Fecha de revisión:** 29 de noviembre de 2026  
**Estado:** Fase B implementada y validada; quedan observaciones de cumplimiento indicadas en este informe.

## 1. Resumen ejecutivo

DCIC-Flix26 implementa una plataforma web con catálogo de películas, perfiles de usuario, reseñas asincrónicas, recomendaciones y un panel de auditoría. La solución usa MongoDB y RabbitMQ oficiales en Docker Compose. La API Gateway es el punto de entrada para el frontend y el único servicio de aplicación conectado simultáneamente a las redes `frontend-net` y `backend-net`.

La pila se reconstruyó desde volúmenes limpios. MongoDB importó el dataset, el agente completó la curación, publicó `data.cleaned` y el recomendador generó su índice en memoria. Al finalizar, los servicios con healthcheck estaban saludables. También se verificaron el aislamiento de red del frontend, el recorrido de una reseña desde la interfaz hasta su persistencia y la vista oculta `/audit`.

**Resultado general:** la arquitectura, los flujos principales, la interfaz y el aislamiento están implementados. No corresponde declarar cumplimiento total todavía: la imputación de ratings usó el fallback local y no un LLM en la ejecución evaluada, y aunque el p99 de las mediciones quedó bajo 100 ms, se observaron máximos individuales superiores a ese límite.

## 2. Alcance y especificaciones de referencia

Este informe toma como fuente las reglas persistentes del proyecto en [`.github/copilot-instructions.md`](./.github/copilot-instructions.md), el Compose vigente en [`docker-compose.yml`](./docker-compose.yml), la documentación de uso en [`README.md`](./README.md) y el alcance de Fase B descrito en [`IMPLEMENTATION_PLAN_B.md`](./IMPLEMENTATION_PLAN_B.md).

Los requisitos de partida son:

1. La entrega debe iniciar mediante Docker Compose, sin migraciones ni inicializaciones manuales.
2. MongoDB y RabbitMQ deben usar sus imágenes oficiales.
3. Deben existir redes separadas para frontend y backend, con el frontend aislado de MongoDB.
4. El Gateway debe recibir las solicitudes, publicar interacciones y consultar recomendaciones.
5. El worker debe persistir en forma asincrónica votos y comentarios.
6. El agente debe importar y sanear el dataset durante Cold Start, registrar correcciones y emitir `data.cleaned`.
7. El frontend debe reflejar el estado de curación e impedir temporalmente votos y recomendaciones.
8. `/audit` debe mostrar métricas y trazabilidad Antes/Después sin aparecer en la navegación.
9. El recomendador debe precomputar su índice en RAM y responder en menos de 100 ms.
10. Las variables de conexión deben centralizarse en Compose y los errores de API deben usar JSON estructurado.

## 3. Arquitectura implementada

La configuración se encuentra en [`docker-compose.yml`](./docker-compose.yml).

| Servicio | Función |
|---|---|
| `mongodb` | Base de datos oficial `mongo:latest`; recibe el dataset inicial y conserva datos en volumen. |
| `rabbitmq` | Broker oficial `rabbitmq:3-management`; transporte de interacciones y eventos internos. |
| `backend-api` | API Gateway/BFF Express; expone estado, catálogo, auditoría, interacciones y proxy de recomendaciones. |
| `cleaning-agent` | Importa/verifica y sanea datos, registra auditoría e informa la finalización de la curación. |
| `ingestion-worker` | Consume la cola de interacciones y persiste reseñas en MongoDB. |
| `recommendation-service` | Construye índices y listas de recomendación en memoria; atiende solicitudes internas. |
| `frontend` | Aplicación Next.js para explorar el catálogo, leer y enviar reseñas y consultar `/audit`. |

### Redes y exposición

- `backend-net` y `frontend-net` están definidas como redes independientes.
- `frontend` está conectado únicamente a `frontend-net`.
- `backend-api` conecta ambas redes y funciona como Gateway.
- MongoDB, RabbitMQ y el recomendador no publican puertos de aplicación al host.
- El único puerto web publicado es el del frontend, por defecto `3001`.
- El navegador utiliza Route Handlers del frontend; no se conecta directamente a MongoDB, RabbitMQ ni al recomendador.

La verificación de membresía de redes, DNS y conectividad desde el frontend se ejecutó con [`scripts/verify-network-isolation.sh`](./scripts/verify-network-isolation.sh). El resultado fue satisfactorio: los destinos privados no se resolvieron ni aceptaron conexiones desde el frontend, y el Gateway sí fue alcanzable.

## 4. Flujos funcionales

### 4.1 Cold Start y saneamiento

Al iniciar con el volumen de MongoDB vacío, el contenedor importa el dataset montado desde `dataset/`. El agente registra el estado de curación en `system_state`, aplica saneamiento determinístico y guarda correcciones en `audit_logs`; los datos descartados se conservan en cuarentena.

En el arranque limpio verificado:

- Importación comprobada: **19.842 películas y 61.488 reseñas**.
- Tras saneamiento, el recomendador indexó **19.128 películas y 59.055 reseñas**, para **2.000 usuarios**.
- La curación terminó con estado `done` y `data_cleaned=true`.
- El agente emitió `data.cleaned`; el índice se completó en aproximadamente **16,2 s**.
- El panel registró **9.387 intervenciones** distribuidas en **11 categorías**.

Las categorías observadas incluyen deduplicación, votos duplicados, géneros, usuarios/reseñas inválidos, imputación y normalización de ratings, fechas, duración y año, y comentarios descartados.

### 4.2 Interacciones asincrónicas

El frontend envía la reseña al Gateway. El Gateway valida el usuario, la película y el rating permitido (1–5), y publica el evento en `user_interactions`. El worker lo consume y persiste el cambio en MongoDB. La documentación de la API y el flujo están en [`backend-api/src/index.js`](./backend-api/src/index.js) y [`ingestion-worker/src/index.js`](./ingestion-worker/src/index.js).

Se envió una reseña de prueba desde el formulario web: el frontend confirmó su recepción y, tras el procesamiento del worker, la reseña apareció en la vista de la película con el rating y el comentario esperados. Esta comprobación se hizo antes de la prueba final con `down -v`; por tanto, ese registro temporal se eliminó al recrear los volúmenes.

### 4.3 Recomendaciones

El servicio combina señales colaborativas y de contenido/popularidad. Precarga los datos, crea índices y calcula listas Top-N en RAM; evita consultar MongoDB para cada ranking. Devuelve estrategia, resultados, motivos y `took_ms`. También excluye títulos ya puntuados y utiliza una lista popular como fallback.

La API devuelve `503` durante el indexado y pasa a lista cuando `recommender_ready=true`. La ruta del servicio se implementa en [`recommendation-service/src/index.js`](./recommendation-service/src/index.js), con medición reproducible en [`recommendation-service/scripts/benchmark.js`](./recommendation-service/scripts/benchmark.js).

### 4.4 Frontend y auditoría

El frontend implementa catálogo paginado con búsqueda y filtros, selector de perfil, detalle de película, reseñas y formulario de valoración. Consulta periódicamente el estado: durante Cold Start muestra el aviso y deshabilita temporalmente las recomendaciones y el envío de votos; al completar curación e indexado, los habilita sin requerir recarga.

La ruta `/audit` no está enlazada desde la navegación. Tras cargar los datos, el tablero mostró 9.387 registros, 11 categorías y comparativas Antes/Después con justificaciones. Las pantallas principales están en [`frontend/app/page.js`](./frontend/app/page.js), [`frontend/app/movies/[id]/page.js`](./frontend/app/movies/[id]/page.js) y [`frontend/app/audit/page.js`](./frontend/app/audit/page.js).

La interfaz recibió un rediseño responsive con paleta nocturna teal, tipografías Manrope y Bebas Neue, pósteres con fallback y menú móvil. Las variables de fuente se aplican en la raíz del documento para que los tokens CSS las resuelvan correctamente. En la validación visual, el inicio mostró 20 películas, 10 recomendaciones y colecciones por género; se comprobó el orden “Mejor valoradas”, la búsqueda por título con un resultado y el formulario de valoración sin enviar datos. La vista de detalle conservó su póster y formulario; `/audit` mostró los 9.387 registros. En escritorio (1.425 px) y móvil (375 px) no hubo desbordamiento horizontal. La compilación de producción del frontend finalizó correctamente.

## 5. Matriz de cumplimiento

| Requisito | Estado | Evidencia y observación |
|---|---|---|
| MongoDB y RabbitMQ oficiales | **Cumplido** | Compose usa `mongo:latest` y `rabbitmq:3-management`. |
| Redes `backend-net` y `frontend-net` separadas | **Cumplido** | Definidas en Compose y verificadas desde el contenedor frontend. |
| Frontend sin acceso a MongoDB | **Cumplido** | DNS y conexión TCP bloqueados; frontend solo pertenece a `frontend-net`. |
| Gateway conectado a ambas redes | **Cumplido** | Confirmado por el script de aislamiento. |
| Dataset importado y limpieza automática en Cold Start | **Cumplido** | Importación, curación y reconstrucción del índice observadas desde volúmenes limpios. |
| Evento `data.cleaned` y bandera del recomendador | **Cumplido** | El agente emitió el evento; estado final `data_cleaned=true`, `recommender_ready=true`. |
| Worker persiste reseñas asincrónicas | **Cumplido** | Prueba desde el frontend; la reseña procesada apareció en MongoDB/UI. |
| Bloqueo y desbloqueo automático en frontend | **Cumplido** | Se observó el estado bloqueado y su desaparición tras estar listos los servicios. |
| Panel oculto `/audit` | **Cumplido** | Ruta accesible manualmente, ausente de la navegación, con datos y comparativas. |
| Recomendaciones precomputadas en RAM | **Cumplido** | Índice listo al arranque; respuesta observada con 10 resultados y `took_ms` submilisegundo. |
| Latencia menor a 100 ms | **Parcial** | El p99 medido estuvo bajo 100 ms; se observaron valores máximos superiores. No se puede afirmar que cada solicitud cumpla el límite estricto. |
| Análisis de sentimiento mediante LLM | **No cumplido en la ejecución verificada** | Compose usa `LLM_PROVIDER=none` y no tiene API key; las imputaciones registraron `provider=local-lexicon`. |
| Variables de conexión centralizadas en Compose | **Cumplido** | URI, credenciales y parámetros se configuran mediante variables de entorno de Compose. |
| Único comando de entrega | **Validado con una salvedad** | Se reconstruyó y arrancó la pila con `docker compose up --build -d` después de borrar volúmenes. El `-d` solo cambia el modo de ejecución, pero la última prueba no ejecutó literalmente la variante en primer plano. |
| Reproducción/transmisión de películas | **No verificado / fuera del alcance implementado** | La aplicación ofrece catálogo, detalles y reseñas; no se encontró un flujo de reproducción de video en la interfaz descrita. |

## 6. Resultados de pruebas

### 6.1 Construcción y arranque limpio

Se eliminaron volúmenes previos con `docker compose down -v` y se reconstruyeron/arrancaron todos los servicios. El build terminó correctamente. Al completar la inicialización, MongoDB, RabbitMQ, Gateway, frontend y recomendador figuraban saludables; el agente y el worker estaban en ejecución (no tienen healthcheck configurado).

El estado final consultado por el frontend fue:

```json
{
  "cleaning_status": "done",
  "data_cleaned": true,
  "recommender_ready": true
}
```

### 6.2 Latencia de recomendaciones

El benchmark de 200 consultas por estrategia midió:

| Escenario | p50 | p95 | p99 | Máximo |
|---|---:|---:|---:|---:|
| Usuario con historial, híbrido | 4,31 ms | 21,46 ms | 83,23 ms | 208,06 ms |
| Fallback popular simulado | 2,52 ms | 6,10 ms | 16,16 ms | 59,02 ms |
| Gateway, 200 solicitudes híbridas | 6,88 ms | 14,08 ms | 61,20 ms | 521,85 ms |

El límite de p99 utilizado por el benchmark se cumplió en ambos escenarios. Sin embargo, los máximos observados superan 100 ms en el escenario personalizado y a través del Gateway. El tiempo `took_ms` de una respuesta observada fue `0,005 ms`; ese campo mide el acceso a resultados precomputados, no toda la latencia HTTP. Por ello, el rendimiento normal es bajo, pero **el requisito absoluto de menos de 100 ms para cada solicitud no queda demostrado**.

Además, el dataset tiene historial para los 2.000 usuarios. El escenario popular se probó forzando el modo fallback; no había un usuario real sin historial para probar ese caso de forma natural.

### 6.3 Aislamiento

`scripts/verify-network-isolation.sh` pasó en el arranque limpio:

- Frontend solo en `frontend-net`.
- Gateway en ambas redes.
- Frontend sin resolución/conexión a MongoDB, RabbitMQ (5672/15672) ni recomendador.
- Gateway alcanzable desde frontend.
- MongoDB sin puerto publicado al host.

## 7. Desviaciones, riesgos y acciones recomendadas

1. **LLM no habilitado por defecto.** En Compose, `LLM_PROVIDER` vale `none` y `LLM_API_KEY` está vacío. El agente dispone de caminos de proveedor, pero en la corrida auditada las 2.130 imputaciones utilizaron `local-lexicon`. Para cumplir literalmente el requisito, debe configurarse un proveedor y credencial mediante variables de entorno y volver a ejecutar la prueba limpia. La clave no debe guardarse en el repositorio.
2. **Límite estricto de latencia.** El benchmark pasa por p99, pero presenta máximos atípicos superiores a 100 ms. Conviene repetir la medición en el entorno de evaluación y fijar si el criterio se juzga por percentil o por cada solicitud; para el criterio literal, los máximos también deben quedar debajo del umbral.
3. **Vulnerabilidades de dependencias.** Durante una instalación previa del frontend se informaron dos vulnerabilidades (una moderada y una alta). No se realizó auditoría ni actualización en esta fase; se recomienda revisar el reporte de dependencias antes de una publicación.
4. **Credenciales predeterminadas.** Compose contiene credenciales de desarrollo por defecto para RabbitMQ. Son sustituibles mediante variables, pero no deben reutilizarse en un despliegue expuesto.
5. **Prueba de entrega.** La última reconstrucción se hizo en modo detached (`-d`). Aunque se confirmó el build y el estado de los servicios, falta repetir literalmente `docker compose up --build` en primer plano si se requiere evidenciar exactamente el comando de evaluación.
6. **Alcance de streaming.** El objetivo general denomina al proyecto plataforma de streaming, pero la implementación validada cubre el catálogo y las reseñas; no se validó reproducción de contenido audiovisual.
7. **Carga inicial del catálogo.** Durante una navegación de prueba se observó un `502` aislado; al recargar, el catálogo y las recomendaciones cargaron correctamente. El proxy del frontend tiene un timeout de 10 segundos, por lo que conviene investigar si el retraso de las consultas iniciales vuelve a superar ese límite.

## 8. Ejecución y verificación

Desde la raíz del proyecto:

```powershell
docker compose up --build
```

La aplicación queda disponible en `http://localhost:3001`. El Gateway, MongoDB, RabbitMQ y el recomendador son internos a Docker. Para una prueba destructiva desde cero se pueden recrear los volúmenes, pero `docker compose down -v` elimina los datos persistidos y no forma parte del comando de entrega.

Comprobaciones complementarias documentadas en [`README.md`](./README.md):

```powershell
docker compose exec recommendation-service npm run benchmark -- http://localhost:3100
```

```bash
bash ./scripts/verify-network-isolation.sh
```

La vista de auditoría se abre manualmente en `http://localhost:3001/audit`.

## 9. Conclusión

La solución implementa los componentes y flujos principales de DCIC-Flix26 y superó la prueba de reconstrucción desde volúmenes limpios, el aislamiento de red y la integración de reseñas. La interfaz de auditoría refleja las correcciones reales generadas por el agente y el recomendador responde con resultados precomputados.

Para cerrar el cumplimiento integral de las especificaciones iniciales, quedan dos validaciones funcionales importantes: habilitar y demostrar un proveedor LLM real para la imputación por sentimiento, y asegurar/documentar el objetivo de latencia según el criterio estricto de menos de 100 ms. También se recomienda revisar las vulnerabilidades reportadas de dependencias antes de considerar la solución lista para producción.
