# Plan de implementacion - DCIC-Flix26 Fase A

## 1. Objetivo

Construir la Fase A con MongoDB, RabbitMQ, API Gateway, Worker de Ingesta y Agente de Saneamiento. El entregable debe arrancar solo con `docker compose up --build`, sin pasos manuales ni migraciones.

## 2. Tecnologias

- API Gateway: Node.js 20 con Express.
- MongoDB: imagen oficial `mongo:latest`.
- RabbitMQ: `rabbitmq:3-management`.
- Worker y Agente de Saneamiento: servicios Node.js independientes.
- Persistencia: Mongoose no es obligatorio; se usara el driver oficial `mongodb` para conservar el control de operaciones masivas.
- Cliente RabbitMQ: `amqplib`.
- LLM configurable: `gemini`, `openai` u `ollama` mediante `LLM_PROVIDER`; si falta clave o falla el proveedor se usara un clasificador local por reglas.
- Fase B: se reservan carpetas y el recomendador se implementara despues de aprobar la Fase A.

## 3. Estructura propuesta

```text
.
├── docker-compose.yml
├── IMPLEMENTATION_PLAN.md
├── README.md
├── dataset/
│   ├── mongo-init.sh
│   ├── movies.json.gz
│   └── reviews.json.gz
├── scripts/
│   └── smoke-test-a.sh
├── backend-api/
│   ├── Dockerfile
│   ├── package.json
│   └── src/
├── ingestion-worker/
│   ├── Dockerfile
│   ├── package.json
│   └── src/
├── cleaning-agent/
│   ├── Dockerfile
│   ├── package.json
│   └── src/
├── recommendation-service/
│   └── README.md
└── frontend/
    └── README.md
```

## 4. Modelo de datos y estado

- Se conservaran las colecciones `movies`, `reviews` y `audit_logs`.
- Se anadira `quarantine_reviews` para reseñas invalidas o huérfanas.
- `system_state` tendra una sola fila con `_id: "system_state"` y los campos definidos en el contexto.
- Los correos, identificadores y objetos extendidos se importaran primero tal como vienen en el dataset.

## 5. Secuencia de tareas

### Tarea 1 - Contenedores base

1. Crear `docker-compose.yml` con MongoDB, RabbitMQ y las redes `backend-net` y `frontend-net`.
2. Montar `dataset/` en `/docker-entrypoint-initdb.d` como solo lectura.
3. Publicar unicamente los puertos del frontend y, opcionalmente, RabbitMQ.
4. Agregar healthchecks y reinicios por backoff.

Verificacion: comprobar las redes, que Mongo no tenga puerto publicado y que las colecciones contengan los conteos del dataset.

### Tarea 2 - API Gateway

1. Crear el servicio Express y su Dockerfile.
2. Implementar salud, estado, catalogo, usuarios, auditoria e interacciones.
3. Bloquear interacciones mientras `data_cleaned` sea falso.
4. Publicar mensajes versionados y persistentes en `user_interactions`.

Verificacion: levantar el stack y ejecutar `curl` sobre `/health`, `/status`, `/movies`, `/users` y `/interactions`.

### Tarea 3 - Agente de saneamiento

1. Esperar conteos minimos de Mongo y leer `system_state`.
2. Implementar Warm Start y Cold Start idempotente.
3. Crear un snapshot de idempotencia antes de modificar datos.
4. Normalizar peliculas y reseñas con logs de auditoría por correccion.
5. Deduplicar, reasignar reseñas y crear registros canonicos.
6. Enviar imputaciones de rating a lotes con concurrencia acotada, reintentos y timeout.
7. Usar fallback local ante ausencia de clave o fallo del proveedor.
8. Marcar `done` y publicar `data.cleaned`.

Verificacion: consultar Mongo, validar criterios de ausencia de anomalías y revisar `audit_logs`.

### Tarea 4 - Worker asincrono

1. Declarar exchange, cola durable, cola DLQ y mensajes persistentes.
2. Consumir `user_interactions` con prefetch limitado y ack manual.
3. Validar el esquema nuevamente y aplicar upsert por `(user_id, movie_id)`.
4. Clasificar errores transitorios y permanentes; enviar los permanentes a la DLQ.

Verificacion: publicar una interaccion, observar la cola y confirmar el upsert en `reviews`.

### Tarea 5 - Automatizacion de aceptacion

1. Crear `scripts/smoke-test-a.sh` para arrancar componentes y validar Checkpoint A.
2. Documentar el resultado de Docker, APIs, Mongo, RabbitMQ y reinicio Warm Start en `README.md`.
3. Ejecutar desde cero, luego reinicio sin `-v`, y registrar logs y evidencias.

## 6. Criterios de verificacion

- `docker compose up --build` funciona desde cero.
- Mongo importa aproximadamente 19.842 peliculas y 61.488 reseñas.
- Estado pasa de `running` a `done`.
- Las colecciones no contienen las anomalías prohibidas por el Checkpoint A.
- Las correcciones tienen antes/después y las imputaciones LLM tienen justificación.
- Las interacciones quedan bloqueadas durante el Cold Start y se aceptan al finalizar.
- El reinicio sin volumen conserva `done` y no reprocesa.
- RabbitMQ muestra el evento `data.cleaned`.

## 7. Reglas de implementacion

- Conservar el script de inicializacion de Mongo seguro ante reejecucion.
- No publicar el puerto de Mongo al host.
- Registrar toda correccion o descarte; no borrar datos huérfanos sin cuarentena.
- Usar reintentos con backoff para Mongo y RabbitMQ.
- Mantener mensajes JSON versionados, persistentes y con ack manual.
- No implementar frontend ni recomendador hasta completar y aprobar la Fase A.
