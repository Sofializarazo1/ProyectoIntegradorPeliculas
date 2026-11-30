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
| `recommendation-service` | Indice hibrido en RAM y endpoint interno de recomendaciones |
| `frontend` | Catalogo Next.js, perfiles, reseñas y panel oculto `/audit` |

El estado global vive en `system_state` (`cleaning_status`, `data_cleaned`, `recommender_ready` y marcas de tiempo). Las correcciones quedan en `audit_logs`; los descartes se conservan en `quarantine_reviews`.

## Recomendaciones

El servicio carga peliculas, reseñas, popularidad, preferencias por genero y co-valoraciones por pares al iniciar. Mantiene los indices y las listas Top-N en memoria: no entrena ni consulta MongoDB durante cada peticion. El ranking hibrido combina reseñas de usuarios similares, peliculas ya valoradas, afinidad de genero y popularidad. Los usuarios sin historial reciben la lista popular; siempre se excluyen peliculas ya puntuadas. Cada resultado incluye `movie`, `score` y `reason`; cada respuesta expone `took_ms`.

Al recibir `data.cleaned` (o detectar datos ya curados en Warm Start), construye el indice y marca `recommender_ready`. Mientras indexa, el servicio responde `503` con `{"status":"indexing"}` y el Gateway conserva ese estado.

## API Gateway

- `GET /health`
- `GET /status`
- `GET /movies?page=1&limit=20&search=&genre=&year=`
- `GET /movies/:id`
- `GET /users?page=1&limit=100`
- `POST /interactions` — requiere usuario `usr_0001`–`usr_2000`, pelicula existente y rating 1–5 o comentario; devuelve `202`. Devuelve `423` si la curacion aun no termino.
- `GET /audit/summary`
- `GET /audit/logs?page=1&limit=50&category=`
- `GET /recommendations/:user_id`

RabbitMQ usa `user_interactions` para los eventos versionados de interaccion y `dcic.events` con la clave `data.cleaned` para avisar al recomendador. Interacciones irrecuperables van a `user_interactions.dlq`.

## Frontend

La URL local predeterminada es `http://localhost:3001`. La pagina principal permite explorar por titulo, genero y año, seleccionar un perfil entre `usr_0001` y `usr_2000`, abrir peliculas, leer reseñas y consultar recomendaciones. El estado se consulta periodicamente sin recargar: durante Cold Start la curacion se informa y se deshabilitan votos/recomendaciones; se reactivan cuando `data_cleaned` y `recommender_ready` son verdaderos. Solo el Frontend publica un puerto HTTP de aplicacion en el host; la API Gateway se alcanza dentro de Docker por medio del Frontend.

`/audit` no se enlaza en la navegacion. La ruta muestra conteos por categoria y registros paginados con valores antes/despues y justificacion de imputaciones.

## Configuracion

Copiar `.env.example` como `.env` y editarlo antes de arrancar; Compose carga ese archivo automáticamente, por lo que la evaluación continúa usando un único comando: `docker compose up --build`. `.env` está excluido por `.gitignore`; nunca subir claves reales.

- **LLM:** el proveedor predeterminado es Gemini, pero sin `LLM_API_KEY` se usa el fallback local determinístico y no se realizan llamadas externas. Para imputar con Gemini, configurar `LLM_API_KEY` y, opcionalmente, `LLM_MODEL`. También se admiten `LLM_PROVIDER=openai` (usa `LLM_API_KEY`, `LLM_MODEL` y opcionalmente `LLM_API_URL`) y `LLM_PROVIDER=openai-compatible` con `LLM_API_URL` apuntando al endpoint `/v1/chat/completions`; el proveedor compatible acepta clave opcional, útil para servicios locales. Para Ollama, configurar `LLM_PROVIDER=ollama`, `LLM_MODEL` y `OLLAMA_URL`; en Docker Desktop para Windows la URL predeterminada usa `host.docker.internal`. Revisar cuotas/costos antes de curar el dataset completo.
- **Auditoría del LLM:** cada rating imputado registra `provider`, `method`, `model`, justificación y, si aplica, `fallback_reason`. Un error del proveedor o una clave ausente no detiene la curación; queda claramente indicado como `local-lexicon` en `/audit`.
- **RabbitMQ:** cambiar `RABBITMQ_USER` y `RABBITMQ_PASSWORD` en `.env`; Compose deriva de ellos la URI usada por todos los servicios. Si se configura `RABBITMQ_URI` explícitamente, usar una URI AMQP completa y codificar caracteres especiales de usuario/contraseña.
- **MongoDB:** por defecto se usa Mongo local sin autenticación. Para activar auth, configurar ambos `MONGO_INITDB_ROOT_USERNAME` y `MONGO_INITDB_ROOT_PASSWORD`, y establecer `MONGODB_URI` con el usuario/contraseña codificados y `authSource=admin`. Mongo no publica puertos al host. Cambiar credenciales no modifica usuarios existentes en un volumen ya inicializado.
- **MongoDB Atlas existente:** configurar `MONGODB_URI` con el URI `mongodb+srv://` de Atlas, `MONGO_INITDB_SKIP_DATASET=true` y `MONGODB_PRESERVE_EXISTING_DATA=true`. Todos los servicios backend usan ese URI; el contenedor oficial de Mongo local sigue presente en Compose pero omite la importación del dataset. Crear en Atlas un usuario con permisos `readWrite` sobre `peliculas-proyectos` y permitir en Network Access la IP pública desde la que Docker sale a Internet; evitar `0.0.0.0/0`. Codificar caracteres especiales del usuario/contraseña en el URI y no compartirlo ni subirlo. Para preservar los datos, la base debe contener `movies`, `reviews` y `system_state` con `data_cleaned: true`; si falta ese estado, `cleaning-agent` se detiene sin iniciar cambios.
- **Dataset:** reemplazar `dataset/movies.json.gz` y `dataset/reviews.json.gz`, o apuntar `DATASET_DIR` a una carpeta que contenga esos nombres. Ajustar `DATASET_MIN_MOVIES` y `DATASET_MIN_REVIEWS` si el conjunto es menor. La importación se ejecuta solamente cuando `mongodb_data` está vacío (Cold Start); en Warm Start se conserva la base existente y el agente vuelve a emitir `data.cleaned` si la curación ya terminó. Para reimportar de forma intencional hay que eliminar el volumen con `docker compose down -v` (acción destructiva que borra datos persistidos).
- Las variables adicionales de puertos, colas, límites y concurrencia están declaradas en `.env.example` y centralizadas en `docker-compose.yml`. Los defaults de RabbitMQ son solo para desarrollo local; reemplazarlos para cualquier despliegue compartido.

## Verificacion

1. Cold Start con volumen nuevo: `docker compose up --build`. Mongo importa el dataset, el agente sanea y audita, y el recomendador construye sus índices en memoria tras `data.cleaned`. Warm Start: volver a ejecutar el mismo comando; se conserva el volumen, no se reimporta el dataset y se reconstruye el índice en memoria.
2. Abrir `http://localhost:3001`; probar catalogo, filtros, perfil y detalle. La API y el worker procesan votos de forma asincronica.
3. API: consultar `/health`, `/status`, `/movies?limit=5`, `/audit/summary` y `/recommendations/usr_0001` por medio de las rutas `/api/*` del Frontend o desde la red interna del Gateway. La API Gateway no publica un puerto al host.
4. Benchmark del recomendador: `docker compose exec recommendation-service npm run benchmark -- http://localhost:3100`. Ejecuta 200 peticiones por estrategia y mide p50/p95/p99/máximo; falla si una petición alcanza 100 ms. Benchmark del Gateway desde su contenedor: `docker compose exec backend-api npm run benchmark`. Mide 200 respuestas HTTP completas, falla si el máximo llega a 100 ms e informa `Server-Timing` del Gateway y del servicio.
5. Aislamiento: con Git Bash, ejecutar `bash ./scripts/verify-network-isolation.sh`. Comprueba membresia de redes, DNS y conectividad hacia servicios privados, acceso al Gateway y puertos publicados de Mongo.
6. `/audit` es accesible escribiendo la ruta manualmente; no aparece en la navegación principal. Es una ruta oculta para uso del equipo, no un mecanismo de autorización.

## Pendientes para el equipo

- Configurar una clave privada de proveedor LLM y acordar límites/costos antes de ejecutar la imputación completa en un entorno compartido.
- Definir credenciales de despliegue y habilitar autenticación MongoDB en conjunto con el URI, sin reutilizar valores de desarrollo.
- Acordar cómo se versionarán y actualizarán datasets propios; los `.gz` incluidos son necesarios para el Cold Start de esta entrega.
- Ejecutar ambos benchmarks y la verificación de redes en el entorno objetivo; la latencia real depende de CPU, Docker y carga simultánea.
- Proteger `/audit` con autenticación/autorización si el proyecto se expone fuera del equipo; permanecer fuera de la navegación no restringe el acceso directo.

El benchmark del recomendador mide el endpoint del servicio dentro de su contenedor; el del Gateway mide la respuesta HTTP completa desde `backend-api`. Ambos evitan el costo variable de red externa. Para revisar una solicitud individual, usar `took_ms` y `Server-Timing` (`recommendation` y `gateway`).
