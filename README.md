# DCIC-Flix26

Plataforma web de catálogo cinematográfico, reseñas asincrónicas y recomendaciones personalizadas. La entrega se inicia con `docker compose up --build`; MongoDB importa el dataset montado en `dataset/` cuando el volumen está vacío.

## Arquitectura

```text
 Navegador
    │ HTTP
    ▼
 Frontend (Next.js) ───── frontend-net ─────┐
                                            │
                                      API Gateway (Express)
                                            │
    ┌────────────── backend-net ────────────┼─────────────────┐
    │                                       │                 │
 MongoDB                              RabbitMQ        Recomendador
    ▲                                       ▲                 │
    │                                       │                 │
 Agente de saneamiento              Worker de ingesta ◄──────┘
```

`backend-api` es el unico servicio de aplicacion conectado a las dos redes. El Frontend solo pertenece a `frontend-net`; no puede resolver ni contactar MongoDB, RabbitMQ o el recomendador. MongoDB no publica puertos al host. El Frontend realiza peticiones del navegador a sus Route Handlers, que reenvian a la API Gateway.

## Servicios y estado

| Servicio | Responsabilidad |
| --- | --- |
| `mongodb` | Mongo oficial, dataset inicial e indices persistentes |
| `rabbitmq` | Broker oficial, cola durable de interacciones y exchange de eventos |
| `backend-api` | REST, validacion, auditoria y proxy de recomendaciones |
| `cleaning-agent` | Saneamiento de Cold Start, auditoria y evento `data.cleaned` |
| `ingestion-worker` | Persistencia asincrona con ack manual y DLQ |
| `recommendation-service` | Indices hibridos y de similitud en RAM |
| `frontend` | Catalogo Next.js, perfiles, reseñas y panel oculto `/audit` |

El estado global vive en `system_state` (`cleaning_status`, `data_cleaned`, `recommender_ready` y marcas de tiempo). Las correcciones quedan en `audit_logs`; los descartes se conservan en `quarantine_reviews`.

## Recomendaciones

El servicio carga peliculas, reseñas, popularidad, preferencias por genero y co-valoraciones por pares al iniciar. Mantiene los indices y las listas Top-N en memoria: no entrena ni consulta MongoDB durante cada peticion. El ranking hibrido combina reseñas de usuarios similares, peliculas ya valoradas, afinidad de genero y popularidad. Los usuarios sin historial reciben la lista popular; siempre se excluyen peliculas ya puntuadas. Cada resultado incluye `movie`, `score` y `reason`; cada respuesta expone `took_ms`.

Al recibir `data.cleaned` (o detectar datos ya curados en Warm Start), construye los indices y marca `recommender_ready`. Las peliculas similares se precomputan con generos, año y valoración IMDb, y se consultan por `GET /movies/:id/similar` en el Gateway. Mientras indexa o actualiza el índice, el endpoint de recomendaciones responde `503` con `{"status":"indexing"}` y el Gateway conserva ese estado. `GET /health` es readiness; `GET /health/live` indica que el proceso responde. Compose usa liveness para no marcar como caído un servicio que espera `data.cleaned`.

Tras persistir una interacción, el worker publica `user.interaction.persisted` con confirmación durable. El recomendador agrupa eventos cercanos y reconstruye su índice en segundo plano; las peticiones HTTP no realizan cálculos de entrenamiento. Durante esa reconstrucción la readiness se desactiva y se vuelve a habilitar al terminar.

## API Gateway

- `GET /health`
- `GET /status`
- `GET /movies?page=1&limit=20&search=&genre=&year=`
- `GET /movies/:id`
- `GET /movies/:id/similar?limit=8` — usa el índice precomputado y requiere readiness.
- `GET /users?page=1&limit=100`
- `POST /interactions` — requiere usuario `usr_0001`–`usr_2000`, pelicula existente y rating 1–5 o comentario; devuelve `202`. Devuelve `423` hasta que `data_cleaned` y `recommender_ready` sean verdaderos.
- `GET /audit/summary`
- `GET /audit/logs?page=1&limit=50&category=`
- `GET /recommendations/:user_id`

RabbitMQ usa `user_interactions` para los eventos versionados de interaccion y `dcic.events` con las claves `data.cleaned` y `user.interaction.persisted` para avisar al recomendador. Interacciones irrecuperables van a `user_interactions.dlq`.

## Frontend

La URL local predeterminada es `http://localhost:3001`. La pagina principal permite explorar por titulo, genero y año, seleccionar un perfil entre `usr_0001` y `usr_2000`, abrir peliculas, leer reseñas y consultar recomendaciones. La ficha muestra reparto y, con el índice listo, una sección de peliculas similares. El estado se consulta periodicamente sin recargar: durante Cold Start la curacion se informa y se deshabilitan votos/recomendaciones; un estado `failed` se muestra como fallo, no como spinner. Las funciones se reactivan cuando `data_cleaned` y `recommender_ready` son verdaderos. Solo el Frontend publica un puerto HTTP de aplicacion en el host; la API Gateway se alcanza dentro de Docker por medio del Frontend.

`/audit` no se enlaza en la navegacion. La ruta muestra conteos por categoria y registros paginados con valores antes/despues y justificacion de imputaciones.

## Configuracion

Copiar `.env.example` como `.env` para desarrollo local; Compose carga ese archivo automáticamente y `.env` está excluido por `.gitignore`. Para la evaluación oficial no se requiere `.env`: `docker compose up --build` usa MongoDB y RabbitMQ locales, importa el dataset en un volumen vacío y no depende de Atlas.

- **LLM:** el proveedor predeterminado es Gemini (`gemini-3.5-flash`) y requiere `LLM_API_KEY`; si falta o falla el proveedor, la limpieza falla explícitamente y no usa ratings locales. Para usar deliberadamente el fallback local, establecer `LLM_PROVIDER=none`. La clave de Gemini se envía en el encabezado `x-goog-api-key`, no en la URL. También se admiten `LLM_PROVIDER=openai` (usa `LLM_API_KEY`, `LLM_MODEL` y opcionalmente `LLM_API_URL`) y `LLM_PROVIDER=openai-compatible` con `LLM_API_URL` apuntando al endpoint `/v1/chat/completions`; el proveedor compatible acepta clave opcional, útil para servicios locales. Para Ollama, configurar `LLM_PROVIDER=ollama`, `LLM_MODEL` y `OLLAMA_URL`; en Docker Desktop para Windows la URL predeterminada usa `host.docker.internal`. Revisar cuotas/costos antes de curar el dataset completo.
- **Auditoría del LLM:** cada rating imputado registra `provider`, `method`, `model` y justificación. Cuando se configura un proveedor LLM, un error o una respuesta inválida detiene la curación y no guarda un rating local; `data_cleaned` queda en `false` y no se emite `data.cleaned`. El fallback local solo se usa con la elección explícita `LLM_PROVIDER=none`.
- **RabbitMQ:** cambiar `RABBITMQ_USER` y `RABBITMQ_PASSWORD` en `.env`; Compose deriva de ellos la URI usada por todos los servicios. Si se configura `RABBITMQ_URI` explícitamente, usar una URI AMQP completa y codificar caracteres especiales de usuario/contraseña.
- **MongoDB local (modo oficial):** dejar vacíos `MONGODB_URI`, `MONGO_INITDB_ROOT_USERNAME` y `MONGO_INITDB_ROOT_PASSWORD`; dejar `MONGO_INITDB_SKIP_DATASET=false` y `MONGODB_PRESERVE_EXISTING_DATA=false`. Compose entrega el mismo URI local sin autenticación a Gateway, agente, worker y recomendador. Mongo no publica puertos al host. Las variables root son solo para habilitar autenticación en una instancia local nueva; cambiarlas no reconfigura un volumen ya inicializado.
- **MongoDB Atlas (solo desarrollo/prueba opcional):** se puede configurar `MONGODB_URI` con un URI `mongodb+srv://` y `MONGO_INITDB_SKIP_DATASET=true`. Esta modalidad no forma parte de la entrega oficial y requiere un usuario Atlas `readWrite`, acceso de red permitido y credenciales codificadas en el URI. `MONGODB_PRESERVE_EXISTING_DATA=true` exige que `system_state.data_cleaned` ya sea `true`; nunca usarlo para el primer saneamiento.
- **LLM y límites:** Gemini usa `LLM_PROVIDER=gemini`, `LLM_MODEL` y `LLM_API_KEY`. Las reseñas pendientes se envían en lotes JSON de hasta 150 (`LLM_BATCH_SIZE`), con índice y validación de una respuesta por reseña; 2.130 valoraciones requieren aproximadamente 15 llamadas en vez de 2.130. Se mantiene el intervalo predeterminado de 12,5 segundos (`GEMINI_MIN_REQUEST_INTERVAL_MS`) para respetar el límite de 5 solicitudes por minuto. El timeout por solicitud predeterminado es 120 segundos (`CLEANING_TIMEOUT_MS`) para respuestas de lote grandes. El agente honra `Retry-After`; un límite diario detiene la curación sin fallback ni bucle de reinicios, y un timeout no se reintenta para evitar solicitudes duplicadas. Revisa la cuota disponible antes de arrancar y no pongas API keys en `.env.example` ni en Git.
- **Dataset:** reemplazar `dataset/movies.json.gz` y `dataset/reviews.json.gz`, o apuntar `DATASET_DIR` a una carpeta que contenga esos nombres. Ajustar `DATASET_MIN_MOVIES` y `DATASET_MIN_REVIEWS` si el conjunto es menor. La importación se ejecuta solamente cuando `mongodb_data` está vacío (Cold Start); en Warm Start se conserva la base existente y el agente vuelve a emitir `data.cleaned` si la curación ya terminó. Las ejecuciones interrumpidas retoman la limpieza parcial sin volver a exigir los conteos de la importación original. Para reimportar de forma intencional hay que eliminar el volumen con `docker compose down -v` (acción destructiva que borra datos persistidos).
- Las variables adicionales de puertos, colas, límites y concurrencia están declaradas en `.env.example` y centralizadas en `docker-compose.yml`. Los defaults de RabbitMQ son solo para desarrollo local; reemplazarlos para cualquier despliegue compartido.

## Verificacion

1. Cold Start oficial: `docker compose up --build` con volumen Mongo vacío y `.env` en modo local oficial. Mongo importa el dataset, el agente sanea/audita y el recomendador construye sus índices tras `data.cleaned`. Para verificar imputaciones LLM, revisar el conteo `db.audit_logs.countDocuments({ category: "rating_imputation", method: "llm" })` en `peliculas-proyectos`. Si da cero, confirmar que había ratings pendientes y revisar los logs de `cleaning-agent`; no se vuelve a inferir en una base ya curada.
2. Warm Start: detener/arrancar sin eliminar volúmenes y repetir `docker compose up --build`; la base conserva `data_cleaned: true`, no reimporta ni repite la limpieza y el recomendador reconstruye su índice RAM.
3. Abrir `http://localhost:3001`; probar catálogo, filtros, perfil y detalle. La API y el worker procesan votos de forma asincrónica.
4. API: consultar `/health`, `/status`, `/movies?limit=5`, `/audit/summary` y `/recommendations/usr_0001` por medio de las rutas `/api/*` del Frontend o desde la red interna del Gateway. La API Gateway no publica un puerto al host.
5. Benchmarks (solo cuando `/health` del recomendador está listo): `docker compose exec recommendation-service npm run benchmark -- http://localhost:3100` mide 200 peticiones por estrategia y películas similares; `docker compose exec backend-api npm run benchmark` mide 200 respuestas HTTP completas del Gateway para recomendaciones y similares. Ambos informan p50/p95/p99/máximo y fallan si el máximo alcanza 100 ms. El resultado depende del hardware, Docker y carga simultánea.
6. Aislamiento: con Git Bash, ejecutar `bash ./scripts/verify-network-isolation.sh`. Comprueba membresía de redes, DNS y conectividad hacia servicios privados, acceso al Gateway y puertos publicados de Mongo.
7. `/audit` es accesible escribiendo la ruta manualmente; no aparece en la navegación principal. Es una ruta oculta para uso del equipo, no un mecanismo de autorización.

## Pendientes para el equipo

- Configurar una clave privada de proveedor LLM y acordar límites/costos antes de ejecutar la imputación completa en un entorno compartido.
- Definir credenciales de despliegue y habilitar autenticación MongoDB en conjunto con el URI, sin reutilizar valores de desarrollo.
- Acordar cómo se versionarán y actualizarán datasets propios; los `.gz` incluidos son necesarios para el Cold Start de esta entrega.
- Confirmar Warm Start y ejecutar ambos benchmarks con `data_cleaned: true` y `recommender_ready: true`; no se deben forzar estos flags para saltar la limpieza.
- Ejecutar la imputación LLM y verificar auditorías `method: "llm"` cuando haya cuota disponible; esta tarea se mantiene separada de las pruebas de hoy.
- Proteger `/audit` con autenticación/autorización si el proyecto se expone fuera del equipo; permanecer fuera de la navegación no restringe el acceso directo.

El benchmark del recomendador mide el endpoint del servicio dentro de su contenedor; el del Gateway mide la respuesta HTTP completa desde `backend-api`. Ambos evitan el costo variable de red externa. Para revisar una solicitud individual, usar `took_ms` y `Server-Timing` (`recommendation` y `gateway`).
