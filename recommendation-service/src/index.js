const express = require("express");
const amqp = require("amqplib");
const { MongoClient, ObjectId } = require("mongodb");
const { performance } = require("node:perf_hooks");
const { getSimilarMovies } = require("./similarity");

const app = express();
const mongoUri = process.env.MONGODB_URI;
const rabbitUri = process.env.RABBITMQ_URI;
const port = Number.parseInt(process.env.PORT || "3100", 10);
const defaultLimit = Number.parseInt(process.env.RECOMMENDATION_LIMIT || "10", 10);
const neighborLimit = Number.parseInt(process.env.RECOMMENDATION_NEIGHBORS || "60", 10);
const mongoMaxPoolSize = Number.parseInt(process.env.MONGODB_MAX_POOL_SIZE || "20", 10);
const cleanedEventQueue = "recommendation-service.data-cleaned";
const indexRefreshDebounceMs = 1000;

let mongoClient;
let db;
let rabbitConnection;
let rabbitChannel;
let ready = false;
let indexPromise = null;
let indexData = null;
let recommendationsByUser = new Map();
let similarMoviesById = new Map();
let popularFallback = [];
let indexRefreshTimer = null;
let indexRefreshRequested = false;
let indexRefreshRunning = false;
let indexBuildWaiter = false;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function connectMongo(attempt = 1) {
  try {
    mongoClient = new MongoClient(mongoUri, {
      maxPoolSize: mongoMaxPoolSize,
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000
    });
    await mongoClient.connect();
    db = mongoClient.db();
    console.log("MongoDB connected");
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.error(`MongoDB connection failed; retrying in ${delay}ms`, error.message);
    await sleep(delay);
    return connectMongo(attempt + 1);
  }
}

async function connectRabbit(attempt = 1) {
  try {
    rabbitConnection = await amqp.connect(rabbitUri);
    rabbitChannel = await rabbitConnection.createConfirmChannel();
    await rabbitChannel.assertExchange("dcic.events", "topic", { durable: true });
    await rabbitChannel.assertQueue(cleanedEventQueue, { durable: true });
    await rabbitChannel.bindQueue(cleanedEventQueue, "dcic.events", "data.cleaned");
    await rabbitChannel.bindQueue(cleanedEventQueue, "dcic.events", "user.interaction.persisted");
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.error(`RabbitMQ connection failed; retrying in ${delay}ms`, error.message);
    await sleep(delay);
    return connectRabbit(attempt + 1);
  }
}

function normalizeMovie(movie) {
  const id = movie._id.toString();
  const genres = Array.isArray(movie.genres) ? movie.genres.filter((genre) => typeof genre === "string") : [];
  return {
    id,
    title: movie.title || "Untitled",
    year: movie.year ?? null,
    genres,
    poster: movie.poster || null,
    imdbRating: Number.isFinite(movie.imdb?.rating) ? movie.imdb.rating : null
  };
}

async function createIndex() {
  const startedAt = performance.now();
  const [movies, reviews] = await Promise.all([
    db.collection("movies").find({}, {
      projection: { title: 1, year: 1, genres: 1, poster: 1, "imdb.rating": 1 }
    }).toArray(),
    db.collection("reviews").find({ rating: { $gte: 1, $lte: 5 }, user_id: /^usr_\d{4}$/ }, {
      projection: { movie_id: 1, user_id: 1, rating: 1 }
    }).toArray()
  ]);
  const movieById = new Map(movies.map((movie) => {
    const normalized = normalizeMovie(movie);
    return [normalized.id, normalized];
  }));
  const histories = new Map();
  const popularity = new Map();

  for (const review of reviews) {
    const movieId = review.movie_id?.toString();
    if (!movieId || !movieById.has(movieId) ||
        typeof review.rating !== "number" ||
        !Number.isFinite(review.rating) ||
        review.rating < 1 ||
        review.rating > 5) continue;
    const userHistory = histories.get(review.user_id) || new Map();
    userHistory.set(movieId, review.rating);
    histories.set(review.user_id, userHistory);
    const current = popularity.get(movieId) || { sum: 0, count: 0 };
    current.sum += review.rating;
    current.count += 1;
    popularity.set(movieId, current);
  }

  const popularityScore = new Map();
  for (const [movieId, movie] of movieById) {
    const stats = popularity.get(movieId) || { sum: 0, count: 0 };
    const reviewAverage = (stats.sum + 15) / (stats.count + 5);
    const imdbPrior = movie.imdbRating === null
      ? 3
      : Math.min(Math.max(movie.imdbRating / 2, 1), 5);
    const blendedRating = (reviewAverage * 0.8) + (imdbPrior * 0.2);
    const score = ((blendedRating - 1) / 4) * Math.log1p(stats.count + 1);
    popularityScore.set(movieId, score);
  }

  const pairScores = new Map();
  let processedHistories = 0;
  for (const history of histories.values()) {
    const entries = [...history.entries()].slice(0, 100);
    for (let sourceIndex = 0; sourceIndex < entries.length; sourceIndex += 1) {
      const [sourceId, sourceRating] = entries[sourceIndex];
      let candidates = pairScores.get(sourceId);
      if (!candidates) {
        candidates = new Map();
        pairScores.set(sourceId, candidates);
      }
      for (let targetIndex = 0; targetIndex < entries.length; targetIndex += 1) {
        if (sourceIndex === targetIndex) continue;
        const [targetId, targetRating] = entries[targetIndex];
        const current = candidates.get(targetId) || { sum: 0, support: 0 };
        current.sum += (sourceRating / 5) * (targetRating / 5);
        current.support += 1;
        candidates.set(targetId, current);
      }
    }
    processedHistories += 1;
    if (processedHistories % 10 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  const neighbors = new Map();
  for (const [movieId, candidates] of pairScores) {
    const topCandidates = [...candidates.entries()]
      .map(([candidateId, stats]) => ({
        id: candidateId,
        score: (stats.sum / stats.support) * Math.log1p(stats.support)
      }))
      .sort((left, right) => right.score - left.score)
      .slice(0, neighborLimit);
    neighbors.set(movieId, topCandidates);
  }

  const popularMovies = [...movieById.keys()]
    .sort((left, right) => popularityScore.get(right) - popularityScore.get(left))
    .slice(0, 1000);
  let coldStartUser = null;
  for (let userNumber = 1; userNumber <= 2000; userNumber += 1) {
    const candidate = `usr_${String(userNumber).padStart(4, "0")}`;
    if (!histories.has(candidate)) {
      coldStartUser = candidate;
      break;
    }
  }
  const genreMovies = new Map();
  for (const movie of movieById.values()) {
    for (const genre of movie.genres) {
      const list = genreMovies.get(genre) || [];
      list.push(movie.id);
      genreMovies.set(genre, list);
    }
  }
  for (const list of genreMovies.values()) {
    list.sort((left, right) => popularityScore.get(right) - popularityScore.get(left));
    list.length = Math.min(list.length, 120);
  }

  similarMoviesById = new Map();
  let processedMovies = 0;
  for (const movieId of movieById.keys()) {
    similarMoviesById.set(movieId, getSimilarMovies(movieId, movieById, genreMovies, popularMovies));
    processedMovies += 1;
    if (processedMovies % 100 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  indexData = {
    movieById,
    histories,
    neighbors,
    popularityScore,
    popularMovies,
    genreMovies,
    similarMoviesById,
    benchmarkUsers: {
      personalized: histories.keys().next().value || null,
      coldStart: coldStartUser
    },
    benchmarkMovieId: movieById.keys().next().value || null,
    movieCount: movieById.size,
    reviewCount: reviews.length,
    userCount: histories.size,
    builtAt: new Date().toISOString(),
    buildMs: Math.round(performance.now() - startedAt)
  };
  recommendationsByUser = new Map();
  let processedUsers = 0;
  for (const userId of histories.keys()) {
    recommendationsByUser.set(userId, recommend(userId, 50));
    processedUsers += 1;
    if (processedUsers % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  popularFallback = recommend("usr_0000", 50);
  indexData.buildMs = Math.round(performance.now() - startedAt);
  console.log(`Recommendation index built in ${indexData.buildMs}ms (${indexData.movieCount} movies, ${indexData.reviewCount} reviews, ${indexData.userCount} users)`);
}

async function buildAndPublishReadiness() {
  if (indexPromise) return indexPromise;
  indexPromise = (async () => {
    ready = false;
    await db.collection("system_state").updateOne(
      { _id: "system_state" },
      { $set: { recommender_ready: false } },
      { upsert: true }
    );
    await createIndex();
    await db.collection("system_state").updateOne(
      { _id: "system_state" },
      { $set: { recommender_ready: true } },
      { upsert: true }
    );
    ready = true;
  })();
  try {
    await indexPromise;
  } catch (error) {
    await db.collection("system_state").updateOne(
      { _id: "system_state" },
      { $set: { recommender_ready: false } },
      { upsert: true }
    );
    console.error("Recommendation index build failed", error);
    throw error;
  } finally {
    indexPromise = null;
  }
}

function recommend(userId, limit) {
  const userHistory = indexData.histories.get(userId) || new Map();
  const ranked = new Map();
  const reasons = new Map();
  const addScore = (movieId, score, reason) => {
    if (userHistory.has(movieId) || !indexData.movieById.has(movieId)) return;
    ranked.set(movieId, (ranked.get(movieId) || 0) + score);
    if (reason && !reasons.has(movieId)) reasons.set(movieId, reason);
  };

  if (userHistory.size > 0) {
    const seeds = [...userHistory.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 40);
    for (const [ratedMovieId, rating] of seeds) {
      const seedMovie = indexData.movieById.get(ratedMovieId);
      const preference = rating / 5;
      if (rating >= 3) {
        for (const neighbor of indexData.neighbors.get(ratedMovieId) || []) {
          addScore(neighbor.id, neighbor.score * preference * 5, `Similar viewers liked movies you rated highly`);
        }
        for (const genre of seedMovie.genres) {
          for (const candidateId of indexData.genreMovies.get(genre) || []) {
            addScore(candidateId, 0.08 * preference, `Popular in ${genre}`);
          }
        }
      }
    }
    for (const movieId of indexData.popularMovies.slice(0, 300)) {
      addScore(movieId, indexData.popularityScore.get(movieId) * 0.2, "Popular with reviewers");
    }
  } else {
    for (const movieId of indexData.popularMovies) {
      addScore(movieId, indexData.popularityScore.get(movieId), "Popular with reviewers");
    }
  }

  return [...ranked.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([movieId, score]) => ({
      movie: indexData.movieById.get(movieId),
      score: Number(score.toFixed(4)),
      reason: reasons.get(movieId) || "Popular with reviewers"
    }));
}

function scheduleIndexRefresh() {
  indexRefreshRequested = true;
  if (indexRefreshTimer) clearTimeout(indexRefreshTimer);
  indexRefreshTimer = setTimeout(async () => {
    indexRefreshTimer = null;
    if (indexRefreshRunning) return;
    if (indexPromise) {
      indexRefreshRequested = true;
      if (!indexBuildWaiter) {
        indexBuildWaiter = true;
        const activeBuild = indexPromise;
        activeBuild.then(
          () => {
            indexBuildWaiter = false;
            if (indexRefreshRequested) scheduleIndexRefresh();
          },
          () => {
            indexBuildWaiter = false;
            if (indexRefreshRequested) scheduleIndexRefresh();
          }
        );
      }
      return;
    }
    indexRefreshRunning = true;
    indexRefreshRequested = false;
    try {
      await buildAndPublishReadiness();
    } catch (error) {
      console.error("Recommendation index refresh failed", error.message);
    } finally {
      indexRefreshRunning = false;
      if (indexRefreshRequested) scheduleIndexRefresh();
    }
  }, indexRefreshDebounceMs);
}

app.get("/health", (_request, response) => {
  response.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "indexing",
    index: indexData ? {
      movies: indexData.movieCount,
      reviews: indexData.reviewCount,
      users: indexData.userCount,
      benchmark_users: indexData.benchmarkUsers,
      benchmark_movie_id: indexData.benchmarkMovieId,
      built_at: indexData.builtAt,
      build_ms: indexData.buildMs
    } : null
  });
});

app.get("/health/live", (_request, response) => {
  response.status(200).json({ status: "alive" });
});

app.get("/recommendations/:user_id", (request, response) => {
  const userId = request.params.user_id;
  const userMatch = /^usr_(\d{4})$/.exec(userId);
  if (!userMatch || Number.parseInt(userMatch[1], 10) < 1 || Number.parseInt(userMatch[1], 10) > 2000) {
    return response.status(400).json({ error: "user_id must be between usr_0001 and usr_2000" });
  }
  if (!ready || !indexData) return response.status(503).json({ status: "indexing" });
  const requestedLimit = Number.parseInt(request.query.limit, 10);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : defaultLimit;
  const startedAt = performance.now();
  const forcePopularFallback = request.query.mode === "popular";
  const items = forcePopularFallback
    ? popularFallback.slice(0, limit)
    : (recommendationsByUser.get(userId) || popularFallback).slice(0, limit);
  const tookMs = Number((performance.now() - startedAt).toFixed(3));
  response.set("Server-Timing", `recommendation;dur=${tookMs}`);
  response.json({
    user_id: userId,
    strategy: forcePopularFallback
      ? "popular-fallback"
      : (indexData.histories.has(userId) ? "hybrid-personalized" : "popular-fallback"),
    items,
    took_ms: tookMs
  });
});

app.get("/similar/:movie_id", (request, response) => {
  const movieId = request.params.movie_id;
  if (!ObjectId.isValid(movieId)) return response.status(400).json({ error: "Invalid movie_id" });
  if (!ready || !indexData) return response.status(503).json({ status: "indexing" });
  if (!indexData.movieById.has(movieId)) return response.status(404).json({ error: "Movie not found" });

  const requestedLimit = Number.parseInt(request.query.limit, 10);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 20) : 8;
  const startedAt = performance.now();
  const items = indexData.similarMoviesById.get(movieId) || [];
  const tookMs = Number((performance.now() - startedAt).toFixed(3));
  response.set("Server-Timing", `similar;dur=${tookMs}`);
  response.json({ movie_id: movieId, items: items.slice(0, limit), took_ms: tookMs });
});

app.use((error, _request, response, _next) => {
  console.error("Recommendation request failed", error);
  response.status(500).json({ error: "Internal server error" });
});

async function start() {
  if (!mongoUri || !rabbitUri) throw new Error("MONGODB_URI and RABBITMQ_URI are required");
  await connectMongo();
  await connectRabbit();
  await rabbitChannel.consume(cleanedEventQueue, async (message) => {
    if (!message) return;
    try {
      const event = JSON.parse(message.content.toString("utf8"));
      if (event.event === "data.cleaned") {
        const state = await db.collection("system_state").findOne({ _id: "system_state" });
        if (state?.data_cleaned !== true) throw new Error("Received data.cleaned before Mongo state was committed");
        await buildAndPublishReadiness();
        console.log("Processed data.cleaned; recommender is ready");
      } else if (event.event === "user.interaction.persisted") {
        const state = await db.collection("system_state").findOne({ _id: "system_state" });
        if (state?.data_cleaned === true) scheduleIndexRefresh();
        else console.log("Skipped recommendation refresh before data.cleaned");
      } else {
        throw new Error("Unexpected recommendation event payload");
      }
      rabbitChannel.ack(message);
    } catch (error) {
      rabbitChannel.nack(message, false, false);
      console.error("Could not process recommendation event", error.message);
    }
  }, { noAck: false });

  const server = app.listen(port, "0.0.0.0", async () => {
    console.log(`Recommendation service listening on port ${port}`);
    const state = await db.collection("system_state").findOne({ _id: "system_state" });
    if (state?.data_cleaned === true) {
      await buildAndPublishReadiness();
    } else {
      await db.collection("system_state").updateOne(
        { _id: "system_state" },
        { $set: { recommender_ready: false } },
        { upsert: true }
      );
      console.log("Waiting for data.cleaned");
    }
  });

  process.on("SIGTERM", async () => {
    ready = false;
    await db.collection("system_state").updateOne(
      { _id: "system_state" },
      { $set: { recommender_ready: false } }
    ).catch((error) => console.error("Could not clear readiness", error.message));
    server.close();
    if (rabbitChannel) await rabbitChannel.close().catch(() => {});
    if (rabbitConnection) await rabbitConnection.close().catch(() => {});
    if (mongoClient) await mongoClient.close().catch(() => {});
    process.exit(0);
  });
}

start().catch((error) => {
  console.error("Fatal recommendation service error", error);
  process.exit(1);
});
