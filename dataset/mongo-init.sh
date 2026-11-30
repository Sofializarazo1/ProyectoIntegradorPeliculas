#!/bin/bash
set -e
echo "========================================="
echo "Initializing Database ${MONGO_INITDB_DATABASE:-peliculas-proyectos}"
echo "========================================="
database="${MONGO_INITDB_DATABASE:-peliculas-proyectos}"

if [ "${MONGO_INITDB_SKIP_DATASET:-false}" = "true" ]; then
    echo "Dataset import skipped by configuration."
    exit 0
fi

# Decompress into /tmp so /docker-entrypoint-initdb.d can remain mounted read-only (:ro)
gunzip -c /docker-entrypoint-initdb.d/movies.json.gz > /tmp/movies.json
gunzip -c /docker-entrypoint-initdb.d/reviews.json.gz > /tmp/reviews.json

echo "Importing movies collection..."
mongoimport --db "$database" --collection movies --drop --file /tmp/movies.json

echo "Importing reviews collection..."
mongoimport --db "$database" --collection reviews --drop --file /tmp/reviews.json

rm -f /tmp/movies.json /tmp/reviews.json

echo "Creating initial indexes and system_state..."
mongosh "$database" --eval '
    db.movies.createIndex({ title: 1 });
    db.movies.createIndex({ year: 1 });
    db.reviews.createIndex({ movie_id: 1 });
    db.reviews.createIndex({ user_id: 1 });
    db.reviews.createIndex({ movie_id: 1, user_id: 1 });

    db.system_state.updateOne(
        { _id: "system_state" },
        {
            $setOnInsert: {
                cleaning_status: "pending",
                data_cleaned: false,
                cleaning_started_at: null,
                cleaning_finished_at: null,
                recommender_ready: false
            }
        },
        { upsert: true }
    );
'

echo "Database initialization completed successfully."
