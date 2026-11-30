# REGLAS Y CONTEXTO DEL PROYECTO FINAL: DCIC-FLIX26

## 1. OBJETIVO Y EVALUACIÓN AUTOMATIZADA
- Proyecto final de la materia **Tópicos Avanzados de Desarrollo Web (UNS - 2026)**: Plataforma de streaming y catálogo cinematográfico **DCIC-Flix26**.
- **Evaluación Mandatoria:** La entrega se evaluará ejecutando únicamente el comando `docker compose up --build`. No se permiten pasos manuales adicionales, scripts externos ni migraciones previas.

## 2. REQUISITOS DE ARQUITECTURA Y REDES (ESTRICTO)
- **Servicios Oficiales:** MongoDB (`mongo:latest`) y RabbitMQ (`rabbitmq:3-management`) deben ejecutarse mediante sus imágenes oficiales en `docker-compose.yml`.
- **Aislamiento de Redes (Mínimo Privilegio):**
  - Definir dos redes Docker independientes: `backend-net` y `frontend-net`.
  - El servicio `backend-api` actúa como Gateway/BFF conectado a ambas redes.
  - **REGLA CRÍTICA DE SEGURIDAD:** El contenedor del `frontend` debe estar conectado únicamente a `frontend-net`. NO debe tener conectividad de red, resolución de nombres DNS ni acceso IP directo a MongoDB.

## 3. FLUJOS DE NEGOCIO Y COMPONENTES
1. **API Gateway / Backend:** Recibe las peticiones HTTP del frontend. Publica eventos de interacción en RabbitMQ y consulta el motor de recomendaciones.
2. **Worker de Ingesta Asincrónica:** Consumidor de RabbitMQ que procesa la cola `user_interactions` para persistir votos (1 a 5 estrellas) y comentarios en MongoDB de forma desacoplada.
3. **Agente de Saneamiento y Auditoría (LLM + Reglas):**
   - **Cold Start:** MongoDB carga el dataset inicial (~20k películas, ~61k reseñas). El agente ejecuta saneamiento determinístico (normalización de años, duraciones, deduplicación) e imputa notas `rating: null` analizando el sentimiento del comentario en inglés mediante LLM.
   - Mientras cura, emite estado para que el Frontend bloquee temporalmente votaciones y recomendaciones. Al finalizar, publica la señal `data.cleaned` en RabbitMQ.
   - **Ruta Oculta `/audit`:** Vista en el Frontend que muestra el tablero macro de correcciones y las comparativas "Antes vs. Después" con la justificación del LLM.
4. **Motor de Recomendaciones (< 100 ms):**
   - Modelo colaborativo o híbrido. Debe precomputar e indexar sus matrices o vectores en memoria RAM al arrancar el contenedor.
   - La ruta `/recommendations/:usr_id` **DEBE responder en menos de 100 ms**.

## 4. GUÍA DE ESTILO Y DESARROLLO
- Escribe siempre código completo, modular y listo para producción, sin placeholders ni comentarios `// TODO`.
- Respuestas de error estructuradas en formato JSON: `{ "error": "descripción" }`.
- Asegura que todas las variables de entorno de conexión a MongoDB y RabbitMQ estén centralizadas mediante `docker-compose.yml`.
