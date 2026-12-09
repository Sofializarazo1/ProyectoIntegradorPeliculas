
# DCIC-Flix26

Plataforma web de catálogo cinematográfico, reseñas asincrónicas, recomendaciones personalizadas y asistente cinéfilo con IA.

La entrega se inicia con docker compose up --build; MongoDB importa el dataset montado en dataset/ cuando el volumen está vacío.

# Integrantes: 

Camila Amara.
Sofia Lizarazo.
Angie Mateus.
Laura Vargas.


## Arquitectura

    Navegador
        │ HTTP
        ▼
    Frontend (Next.js) ───── frontend-net ─────┐
                                                │
                                          API Gateway (Express)
                                                │
        ┌────────────── backend-net ────────────┼─────────────────┐
        │                                       │                 │
     MongoDB                                  RabbitMQ       Recomendador
        ▲                                       ▲                 │
        │                                       │                 │
     Agente de saneamiento              Worker de ingesta ◄──────┘

backend-api es el único servicio de aplicación conectado a las dos redes. El Frontend solo pertenece a frontend-net; no puede resolver ni contactar MongoDB, RabbitMQ o el recomendador. MongoDB no publica puertos al host.

El Frontend realiza peticiones del navegador a sus Route Handlers, que reenvían a la API Gateway.

## Servicios y estado

| Servicio | Responsabilidad |
| :--- | :--- |
| mongodb | Mongo oficial, dataset inicial e índices persistentes. |
| rabbitmq | Broker oficial, cola durable de interacciones y exchange de eventos. |
| backend-api | REST, validación, auditoría, proxy de recomendaciones y chat. |
| cleaning-agent | Saneamiento de Cold Start, auditoría y evento data.cleaned. |
| ingestion-worker | Persistencia asíncrona con ack manual y DLQ. |
| recommendation-service | Índices híbridos y de similitud en RAM, endpoints de IA. |
| frontend | Catálogo Next.js, perfiles, reseñas, chat flotante y panel oculto /audit. |

El estado global vive en system_state (cleaning_status, data_cleaned, recommender_ready y marcas de tiempo). Las correcciones quedan en audit_logs; los descartes se conservan en quarantine_reviews.

## Funcionalidades de IA destacadas

1. **Agente de Limpieza con Arquitectura Agéntica (Generator-Orchestrator-Reviewer):** El agente no solo usa un LLM para imputar ratings faltantes, sino que implementa un bucle donde un "Generador" propone el rating, un "Verificador" audita la coherencia (detectando sarcasmo o ambigüedad) y el "Orquestador" decide si guardar el dato o marcarlo para revisión humana.

2. **Traducción Multilingüe Dinámica:** En la ficha de cada película, los usuarios pueden hacer clic en "🌐 Traducir al español" para que las reseñas originales en inglés se traduzcan al instante mediante el LLM, sin recargar la página.

3. **Chat Cinéfilo (RAG - Retrieval-Augmented Generation):** Un asistente flotante permite a los usuarios hacer preguntas en lenguaje natural (ej. *"¿Recomendame una película de ciencia ficción de los 90?"*). El backend busca películas relevantes en MongoDB ($text) y las usa como contexto para que Groq responda con información exacta del catálogo.

4. **Sugerencia de Películas Faltantes:** Los usuarios pueden sugerir títulos que no están en el catálogo. La sugerencia viaja por RabbitMQ, un worker valida que no exista previamente (evitando duplicados) y la guarda como pending o rejected en la base de datos.

5. **Identificador de Películas:** Un endpoint (POST /identify) que permite buscar una película en el catálogo describiendo su trama con lenguaje natural.

6. **Sandbox de Auditoría:** Un endpoint oculto (POST /sandbox/impute) permite a los evaluadores probar la inferencia del LLM en vivo desde el panel /audit con cualquier reseña inventada.

## Recomendaciones

El servicio carga películas, reseñas, popularidad, preferencias por género y co-valoraciones por pares al iniciar. Mantiene los índices y las listas Top-N en memoria: no entrena ni consulta MongoDB durante cada petición.

El ranking híbrido combina reseñas de usuarios similares, películas ya valoradas, afinidad de género y popularidad. Los usuarios sin historial reciben la lista popular; siempre se excluyen películas ya puntuadas.

Cada resultado incluye movie, score y reason; cada respuesta expone took_ms.

Al recibir data.cleaned (o detectar datos ya curados en Warm Start), construye los índices y marca recommender_ready.

Las películas similares se precomputan con géneros, año y valoración IMDb, y se consultan por GET /movies/:id/similar en el Gateway.

Mientras indexa o actualiza el índice, el endpoint de recomendaciones responde 503 con {"status":"indexing"} y el Gateway conserva ese estado.

- GET /health es readiness.
- GET /health/live indica que el proceso responde.

Compose usa liveness para no marcar como caído un servicio que espera data.cleaned.

## API Gateway

| Método | Endpoint | Descripción |
| :--- | :--- | :--- |
| GET | /health | Estado de readiness. |
| GET | /status | Estado general del sistema. |
| GET | /movies?page=1&limit=20&search=&genre=&year= | Listado de películas con filtros y paginación. |
| GET | /movies/:id | Detalle de una película. |
| GET | /movies/:id/similar?limit=8 | Películas similares. |
| GET | /users?page=1&limit=100 | Listado de usuarios. |
| POST | /interactions | Registra reseñas e interacciones. |
| GET | /audit/summary | Resumen de auditoría. |
| GET | /audit/logs?page=1&limit=50&category= | Registros de auditoría paginados. |
| GET | /recommendations/:user_id | Recomendaciones personalizadas. |
| POST | /chat | Chat cinéfilo basado en el catálogo. |
| POST | /translate | Traducción de textos al español mediante LLM. |
| POST | /identify | Identificación de películas por descripción. |
| POST | /suggestions | Recepción y encolado de sugerencias de películas. |
| POST | /sandbox/impute | Prueba de inferencia del LLM con una reseña. |

**Validaciones de interacciones:**

- Requiere un usuario entre usr_0001 y usr_2000.
- La película debe existir en el catálogo.
- El rating debe estar entre 1 y 5, o se puede enviar un comentario.

**Chat:** Las respuestas de FLIX26 se basan en el contexto del sitio y películas relevantes. Utiliza GROQ_CHAT_API_KEY.

## Configuración

Copiar .env.example como .env para desarrollo local. Compose carga ese archivo automáticamente y .env está excluido por .gitignore.

### LLM (Agente de Limpieza)

El agente clasifica primero mediante medianas históricas por usuario y película. Solo las reseñas sin contexto suficiente van al LLM.

El orden predeterminado de proveedores es gemini,groq,openrouter.

Configura una o varias de las siguientes claves:

- GEMINI_API_KEY
- GROQ_API_KEY
- OPENROUTER_API_KEY

Los modelos se configuran con:

- GEMINI_MODEL
- GROQ_MODEL
- OPENROUTER_MODEL

### Chatbot

Configura GROQ_CHAT_API_KEY y, opcionalmente, GROQ_CHAT_MODEL en .env.

Esa clave se entrega solo a backend-api, nunca al navegador.

### RabbitMQ

Cambiar RABBITMQ_USER y RABBITMQ_PASSWORD en .env. Compose deriva de ellos la URI utilizada por todos los servicios.

### MongoDB local

Dejar vacíos los siguientes valores:

- MONGODB_URI
- MONGO_INITDB_ROOT_USERNAME
- MONGO_INITDB_ROOT_PASSWORD

Además, dejar MONGO_INITDB_SKIP_DATASET=false.

### Dataset

La importación se ejecuta solamente cuando mongodb_data está vacío (Cold Start).

Para reimportar hay que eliminar el volumen con:

    docker compose down -v

## Verificación

1. **Cold Start oficial:** Ejecutar docker compose up --build con el volumen Mongo vacío. Mongo importa el dataset, el agente sanea y audita los datos, y el recomendador construye sus índices tras recibir data.cleaned.

2. **Warm Start:** Detener y volver a iniciar los servicios sin eliminar los volúmenes. La base de datos conserva data_cleaned: true.

3. **Frontend:** Abrir http://localhost:3001 y probar:
   - Catálogo de películas.
   - Filtros.
   - Perfiles de usuarios.
   - Reseñas.
   - Botón de traducción.
   - Chat flotante.

4. **Auditoría:** Entrar manualmente a http://localhost:3001/audit para consultar los registros del agente.
