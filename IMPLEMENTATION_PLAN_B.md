# Plan de implementacion - DCIC-Flix26 Fase B

## Alcance

Completar recomendaciones, frontend y verificacion de aislamiento sin reescribir los servicios de Fase A. Los cambios al backend se limitaran al proxy de recomendaciones y a exponer el estado integrado del recomendador.

## Estado actual revisado

- El API Gateway, Worker y Agente de Saneamiento son Node.js con Express, `mongodb` y `amqplib`.
- Las colecciones y contratos existentes son `movies`, `reviews`, `audit_logs`, `system_state`, la cola `user_interactions`, y el exchange `dcic.events` con la clave `data.cleaned`.
- `GET /recommendations/:user_id` todavia responde `503`; `GET /status` lee el estado guardado en MongoDB.
- `frontend/` y `recommendation-service/` contienen solo README placeholder.
- No existe `README.md` en la raiz. Se creara en espanol al documentar la arquitectura y las pruebas de Checkpoint B.
- El motor Docker no estuvo disponible en la ultima sesion, por lo que la verificacion final de Fase A/B debera repetirse cuando Docker Desktop este operativo.

## Decisiones tecnicas

- **Recomendador:** Node.js 20, driver `mongodb`, y modelo hibrido ligero basado en popularidad, genero y co-valoraciones por pelicula. Construira sus mapas y puntajes en memoria al iniciar; no calculara ni entrenara durante una peticion.
- **Evento de disponibilidad:** el recomendador comprobara `system_state.data_cleaned` en el arranque, y consumira `data.cleaned` desde un exchange durable. Solo despues de construir su indice pondra `system_state.recommender_ready = true`.
- **API Gateway:** conservar Express y la ruta existente. Esta consultara al servicio interno y propagara el estado de indexado como `503` JSON, sin exponer el hostname interno al frontend.
- **Frontend:** Next.js con React y App Router. El navegador llamara a rutas locales del frontend; sus Route Handlers reenviaran las peticiones a `backend-api` por `frontend-net`. No se agregaran secretos ni conexiones directas a MongoDB, RabbitMQ o al recomendador.
- **Redes:** `recommendation-service` solo en `backend-net`; `frontend` solo en `frontend-net`; `backend-api` como unico servicio de aplicacion en ambas. MongoDB continuara sin puertos publicados.
- **Verificacion:** benchmark Node para 200 peticiones con p50/p95/p99 y script `scripts/verify-network-isolation.sh` que pruebe aislamiento y conectividad positiva al Gateway.

## Estructura objetivo

```text
.
├── docker-compose.yml
├── README.md
├── IMPLEMENTATION_PLAN_B.md
├── backend-api/
│   └── src/
├── recommendation-service/
│   ├── Dockerfile
│   ├── package.json
│   ├── src/
│   └── scripts/benchmark.js
├── frontend/
│   ├── Dockerfile
│   ├── package.json
│   ├── app/
│   │   ├── api/[...path]/route.js
│   │   ├── audit/page.js
│   │   ├── movies/[id]/page.js
│   │   ├── layout.js
│   │   └── page.js
│   └── public/
└── scripts/
    └── verify-network-isolation.sh
```

## Orden de implementacion y comprobaciones

### B1 - Servicio de recomendaciones

1. Implementar la carga de peliculas y reseñas, el indice en memoria, recomendaciones personalizadas y fallback para usuarios sin historial.
2. Excluir peliculas ya valoradas; devolver top 10 con puntuacion y motivo.
3. Consumir `data.cleaned`, respetar Warm Start/Cold Start y actualizar `recommender_ready`.
4. Exponer el endpoint interno con medicion `took_ms` y healthcheck.
5. Agregar benchmark reproducible de 200 consultas para usuarios con y sin historial.

Comprobar el arranque, el evento, `recommender_ready`, el formato de la respuesta y los percentiles de latencia.

### B2 - Proxy y estado de la API

1. Completar el proxy `GET /recommendations/:user_id` hacia `recommendation-service`.
2. Propagar respuestas JSON y errores estructurados; responder `503` mientras el indice no este listo.
3. Mantener el contrato existente y reflejar `recommender_ready` en `GET /status`.

Comprobar respuestas para usuario valido, entrada invalida, servicio indexando y servicio listo.

### B3 - Frontend y vista de auditoria

1. Crear la aplicacion Next.js y su ruta de proxy server-side hacia el Gateway.
2. Implementar selector `usr_0001`-`usr_2000`, catalogo con busqueda/filtros/paginacion y detalle con reseñas.
3. Consultar `/status` mediante polling: durante la curacion mostrar el banner y bloquear votos/recomendaciones; habilitarlos sin recargar cuando `data_cleaned` y `recommender_ready` sean verdaderos.
4. Enviar interacciones por el Gateway, mostrar la aceptacion `202` y actualizar la vista al persistirse.
5. Crear `/audit` con resumen por categoria, filtros, paginacion y comparativa antes/despues con justificacion. No agregar un enlace a esta ruta en la navegacion.

Comprobar visualmente en navegador el banner, bloqueo/desbloqueo, catalogo, votos y `/audit`.

### B4 - Compose y aislamiento de red

1. Agregar frontend solo a `frontend-net` y recomendador solo a `backend-net`.
2. Mantener el Gateway como unico contenedor de aplicacion conectado a ambas redes.
3. Publicar solo el puerto web y conservar MongoDB sin puertos al host.
4. Agregar healthchecks y dependencias saludables sin pasos manuales de inicializacion.
5. Crear un script de verificacion que compruebe membresia de redes, DNS/acceso denegado a Mongo/RabbitMQ/recomendador desde frontend y acceso permitido al Gateway.

Comprobar cada condicion con Docker inspect y conexiones desde el contenedor frontend.

### B5 - Documentacion y Checkpoint B

1. Documentar en `README.md` (espanol) arquitectura, algoritmo, redes, endpoints y verificacion.
2. Ejecutar benchmark y script de aislamiento; guardar sus salidas como evidencia del reporte.
3. Verificar el recorrido de interaccion desde la interfaz hasta MongoDB.
4. Ejecutar la prueba final solicitada: `docker compose down -v` seguida de `docker compose up --build`.
5. Entregar reporte de criterios con resultados observados; no marcar como aprobado ningun criterio sin salida verificable.

## Criterios de aceptacion

- Stack completo arranca desde cero con `docker compose up --build`.
- Cold Start se refleja en la UI; catalogo disponible y votos/recomendaciones bloqueados hasta la limpieza y el indice.
- Warm Start habilita el servicio en segundos sin reentrenar en las peticiones.
- Recomendaciones de usuarios con y sin historial incluyen top-N, motivos y excluyen peliculas ya valoradas.
- Benchmark de 200 consultas informa p50/p95/p99 y verifica el limite de 100 ms.
- Un voto recorre frontend, Gateway, RabbitMQ, Worker y MongoDB y aparece en la interfaz.
- `/audit` ofrece resumen y detalle con justificaciones, sin enlace de navegacion.
- Script de aislamiento verifica las cinco condiciones requeridas.
- Prueba desde volumenes limpios y README final con evidencia.
