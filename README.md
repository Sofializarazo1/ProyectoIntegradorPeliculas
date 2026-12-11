# DCIC-Flix26

DCIC-Flix26 es una aplicación web para explorar un catálogo de películas, consultar sus detalles y reseñas, y recibir recomendaciones personalizadas. También permite enviar reseñas y utilizar funciones de asistencia y traducción con inteligencia artificial.

La aplicación se ejecuta con Docker Compose. Sus servicios trabajan en conjunto para cargar y preparar el catálogo, guardar las interacciones y ofrecer las funciones disponibles en la interfaz.

## Cómo descargar y ejecutar el proyecto

1. Descargá y descomprimí la carpeta del proyecto.

2. Descargá también la carpeta de configuración `.env` adjunta a la entrega y descomprimila si corresponde.

3. Copiá el archivo `.env` de esa carpeta a la carpeta principal del proyecto, al mismo nivel que `docker-compose.yml`. No lo renombres: debe llamarse exactamente `.env`.

   La carpeta principal debe contener, entre otros, estos elementos:

   ```text
   .env
   docker-compose.yml
   dataset/
   ```

4. Verificá que Docker Desktop esté instalado y en ejecución, y que dentro de `dataset/` estén los archivos `movies.json.gz` y `reviews.json.gz`.

5. Abrí una terminal en la carpeta principal del proyecto y ejecutá:

   ```text
   docker compose up --build
   ```

   Docker descargará las imágenes necesarias, construirá los servicios e iniciará la aplicación. En el primer inicio, la carga y preparación del catálogo pueden tardar unos minutos. Mantené la terminal abierta mientras uses la aplicación.

6. Cuando los servicios hayan iniciado, abrí [http://localhost:3001](http://localhost:3001) en el navegador.

7. Para detener la aplicación, volvé a la terminal y presioná `Ctrl+C`.

El archivo `.env` adjunto es necesario para la configuración de esta entrega. No lo publiques ni lo agregues al repositorio de Git, ya que puede contener credenciales.
