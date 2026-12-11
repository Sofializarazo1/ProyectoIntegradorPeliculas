const express = require("express");
const { MongoClient, ObjectId } = require("mongodb");
const amqp = require("amqplib");
const { performance } = require("node:perf_hooks");
const { buildCatalogContext, buildSystemPrompt, normalizeChatMessages, requestGroqAnswer } = require("./chat-service");

const app = express();
app.use(express.json({ limit: "32kb" }));

const mongoUri = process.env.MONGODB_URI;
const rabbitUri = process.env.RABBITMQ_URI;
const interactionsQueue = process.env.RABBITMQ_USER_INTERACTIONS_QUEUE || "user_interactions";
const recommendationUrl = process.env.RECOMMENDATION_URL || "http://recommendation-service:3100";
const recommendationTimeoutMs = Number.parseInt(process.env.RECOMMENDATION_TIMEOUT_MS || "1000", 10);
const mongoMaxPoolSize = Number.parseInt(process.env.MONGODB_MAX_POOL_SIZE || "20", 10);
const groqChatApiKey = (process.env.GROQ_CHAT_API_KEY || "").trim();
const groqChatModel = process.env.GROQ_CHAT_MODEL || "openai/gpt-oss-120b";

let db;
let mongoClient;
let rabbitConnection;
let rabbitChannel;

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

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
    await wait(delay);
    return connectMongo(attempt + 1);
  }
}

async function connectRabbit(attempt = 1) {
  try {
    rabbitConnection = await amqp.connect(rabbitUri);
    rabbitChannel = await rabbitConnection.createConfirmChannel();
    await rabbitChannel.assertExchange("dcic.events", "topic", { durable: true });
    await rabbitChannel.assertQueue(interactionsQueue, {
      durable: true,
      deadLetterExchange: "",
      deadLetterRoutingKey: `${interactionsQueue}.dlq`
    });
    await rabbitChannel.assertQueue(`${interactionsQueue}.dlq`, { durable: true });
    rabbitConnection.on("close", () => {
      rabbitChannel = null;
      setTimeout(() => connectRabbit(), 1000);
    });
    rabbitConnection.on("error", (error) => console.error("RabbitMQ connection error", error.message));
    console.log("RabbitMQ connected");
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.error(`RabbitMQ connection failed; retrying in ${delay}ms`, error.message);
    await wait(delay);
    return connectRabbit(attempt + 1);
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sanitizeComment(comment) {
  if (typeof comment !== "string") return null;
  return comment.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

app.get("/health", (_request, response) => {
  response.json({ status: "ok", mongo: Boolean(db), rabbitmq: Boolean(rabbitChannel) });
});

app.get("/status", async (_request, response, next) => {
  try {
    const state = await db.collection("system_state").findOne({ _id: "system_state" }) || {};
    response.json({
      cleaning_status: state.cleaning_status || "pending",
      data_cleaned: Boolean(state.data_cleaned),
      cleaning_started_at: state.cleaning_started_at,
      cleaning_finished_at: state.cleaning_finished_at,
      recommender_ready: Boolean(state.recommender_ready)
    });
  } catch (error) {
    next(error);
  }
});

app.get("/movies", async (request, response, next) => {
  try {
    const page = positiveInteger(request.query.page, 1);
    const limit = Math.min(positiveInteger(request.query.limit, 20), 100);
    const filter = {};
    if (request.query.search) {
      const search = String(request.query.search).slice(0, 100);
      filter.title = { $regex: search, $options: "i" };
    }
    if (request.query.genre) {
      filter.genres = { $in: [String(request.query.genre)] };
    }
    if (request.query.year) {
      const year = Number.parseInt(request.query.year, 10);
      if (Number.isInteger(year)) filter.year = year;
    }
    const [items, total] = await Promise.all([
      db.collection("movies").find(filter).sort({ title: 1 }).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("movies").countDocuments(filter)
    ]);
    response.json({ page, limit, total, items });
  } catch (error) {
    next(error);
  }
});

app.get("/movies/:id", async (request, response, next) => {
  try {
    if (!ObjectId.isValid(request.params.id)) return response.status(404).json({ error: "Movie not found" });
    const movie = await db.collection("movies").findOne({ _id: new ObjectId(request.params.id) });
    if (!movie) return response.status(404).json({ error: "Movie not found" });
    
    const reviews = await db.collection("reviews").find({ movie_id: movie._id }).sort({ date: -1 }).limit(100).toArray();
    
    const reviewIds = reviews.map(r => r._id.toString());
    const votes = await db.collection("review_votes").aggregate([
      { $match: { review_id: { $in: reviewIds } } },
      { $group: { _id: "$review_id", count: { $sum: 1 } } }
    ]).toArray();
    const votesMap = new Map(votes.map(v => [v._id, v.count]));

    const reviewsWithVotes = reviews.map(r => ({
      ...r,
      votes_count: votesMap.get(r._id.toString()) || 0
    }));
    
    response.json({ movie, reviews: reviewsWithVotes });
  } catch (error) {
    next(error);
  }
});

app.get("/movies/:id/similar", async (request, response) => {
  const movieId = request.params.id;
  if (!ObjectId.isValid(movieId)) return response.status(400).json({ error: "Invalid movie_id" });
  const limit = Math.min(positiveInteger(request.query.limit, 8), 20);
  const startedAt = performance.now();
  try {
    const upstream = await fetch(
      `${recommendationUrl}/similar/${encodeURIComponent(movieId)}?limit=${limit}`,
      { signal: AbortSignal.timeout(recommendationTimeoutMs) }
    );
    const body = await upstream.json().catch(() => ({ error: "Invalid recommendation service response" }));
    const timings = [
      upstream.headers.get("server-timing"),
      `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`
    ].filter(Boolean);
    response.set("Server-Timing", timings.join(", "));
    response.status(upstream.status).json(body);
  } catch (error) {
    console.error("Similar movies request failed", error.message);
    response.set("Server-Timing", `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`);
    response.status(502).json({ error: "Recommendation service unavailable" });
  }
});

// ── FEATURE: Watchlist (Por ver) ──

app.get("/watchlist/:user_id", async (request, response, next) => {
  try {
    const { user_id } = request.params;
    if (!/^usr_(\d{4})$/.test(user_id)) return response.status(400).json({ error: "Invalid user_id" });
    
    const watchlistItems = await db.collection("watchlist").find({ user_id }).toArray();
    const movieIds = watchlistItems.map(item => new ObjectId(item.movie_id));
    
    const movies = await db.collection("movies").find({ _id: { $in: movieIds } }).toArray();
    const moviesMap = new Map(movies.map(m => [m._id.toString(), m]));

    const result = watchlistItems.map(item => ({
      ...item,
      movie: moviesMap.get(item.movie_id) || null
    })).filter(item => item.movie !== null);

    response.json({ items: result });
  } catch (error) { next(error); }
});

app.post("/watchlist/:user_id/:movie_id", async (request, response, next) => {
  try {
    const { user_id, movie_id } = request.params;
    if (!/^usr_(\d{4})$/.test(user_id)) return response.status(400).json({ error: "Invalid user_id" });
    if (!ObjectId.isValid(movie_id)) return response.status(400).json({ error: "Invalid movie_id" });

    const existing = await db.collection("watchlist").findOne({ user_id, movie_id });

    if (existing) {
      await db.collection("watchlist").deleteOne({ user_id, movie_id });
      response.json({ added: false });
    } else {
      await db.collection("watchlist").insertOne({ user_id, movie_id, created_at: new Date() });
      response.json({ added: true });
    }
  } catch (error) { next(error); }
});

// ── FEATURE: Estadísticas del Perfil ──
app.get("/profile/:user_id", async (request, response, next) => {
  try {
    const { user_id } = request.params;
    if (!/^usr_(\d{4})$/.test(user_id)) return response.status(400).json({ error: "Invalid user_id" });

    const reviews = await db.collection("reviews").find({ 
      user_id, 
      rating: { $gte: 1, $lte: 5 },
      movie_id: { $type: "objectId" } 
    }).toArray();
    
    const watchlistCount = await db.collection("watchlist").countDocuments({ user_id });

    const totalReviews = reviews.length;
    let avgRating = 0;
    let genreCounts = {};

    if (totalReviews > 0) {
      const sum = reviews.reduce((acc, r) => acc + (Number(r.rating) || 0), 0);
      avgRating = (sum / totalReviews).toFixed(1);
      
      const movieIds = reviews.map(r => r.movie_id);
      const movies = await db.collection("movies").find(
        { _id: { $in: movieIds } }, 
        { projection: { genres: 1 } }
      ).toArray();
      
      movies.forEach(m => {
        (m.genres || []).forEach(g => {
          genreCounts[g] = (genreCounts[g] || 0) + 1;
        });
      });
    }

    const topGenres = Object.entries(genreCounts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(g => g[0]);

    response.json({
      total_reviews: totalReviews,
      avg_rating: Number(avgRating),
      top_genres: topGenres,
      watchlist_count: watchlistCount
    });
  } catch (error) {
    console.error("Profile stats error:", error);
    next(error);
  }
});

// ── FEATURE: Reseñas del Perfil ──
app.get("/profile/:user_id/reviews", async (request, response, next) => {
  try {
    const { user_id } = request.params;
    if (!/^usr_(\d{4})$/.test(user_id)) return response.status(400).json({ error: "Invalid user_id" });

    const reviews = await db.collection("reviews").find({ 
      user_id,
      movie_id: { $type: "objectId" }
    }).sort({ date: -1 }).toArray();

    if (reviews.length === 0) {
      return response.json({ items: [] });
    }

    const movieIds = reviews.map(r => r.movie_id);
    const movies = await db.collection("movies").find(
      { _id: { $in: movieIds } },
      { projection: { title: 1, poster: 1, year: 1 } }
    ).toArray();

    const moviesMap = new Map(movies.map(m => [m._id.toString(), m]));

    const result = reviews.map(review => ({
      ...review,
      movie: moviesMap.get(review.movie_id.toString()) || null
    })).filter(item => item.movie !== null);

    response.json({ items: result });
  } catch (error) {
    next(error);
  }
});

app.get("/users", async (request, response, next) => {
  try {
    const page = positiveInteger(request.query.page, 1);
    const limit = Math.min(positiveInteger(request.query.limit, 100), 500);
    const users = [];
    for (let index = (page - 1) * limit + 1; index <= Math.min(page * limit, 2000); index++) {
      users.push(`usr_${String(index).padStart(4, "0")}`);
    }
    response.json({ page, limit, total: 2000, items: users });
  } catch (error) {
    next(error);
  }
});

app.post("/interactions", async (request, response, next) => {
  try {
    const state = await db.collection("system_state").findOne({ _id: "system_state" });
    if (!state || state.data_cleaned !== true || state.recommender_ready !== true) {
      return response.status(423).json({
        error: "System is not ready",
        detail: "Interactions are locked until data cleaning and recommendation indexing are complete"
      });
    }
    const { user_id, movie_id, rating, comment, has_spoilers } = request.body || {};
    if (typeof user_id !== "string" || !/^usr_(\d{4})$/.test(user_id)) {
      return response.status(400).json({ error: "Invalid user_id" });
    }
    const userNumber = Number.parseInt(user_id.slice(4), 10);
    if (userNumber < 1 || userNumber > 2000) {
      return response.status(400).json({ error: "Invalid user_id" });
    }
    if (typeof movie_id !== "string" || !ObjectId.isValid(movie_id)) {
      return response.status(400).json({ error: "Invalid movie_id" });
    }
    const movie = await db.collection("movies").findOne({ _id: new ObjectId(movie_id) });
    if (!movie) return response.status(400).json({ error: "Movie does not exist" });
    if (rating !== undefined && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      return response.status(400).json({ error: "Rating must be an integer from 1 to 5" });
    }
    const cleanComment = sanitizeComment(comment);
    if (comment !== undefined && (typeof comment !== "string" || cleanComment.length > 1000)) {
      return response.status(400).json({ error: "Invalid or oversized comment" });
    }
    if (rating === undefined && (!cleanComment || cleanComment.length === 0)) {
      return response.status(400).json({ error: "A rating or comment is required" });
    }
    if (!rabbitChannel) return response.status(503).json({ error: "Message broker unavailable" });
    
    const message = {
      schema_version: "1.0",
      message_id: new ObjectId().toHexString(),
      user_id,
      movie_id,
      rating,
      comment: cleanComment,
      has_spoilers: Boolean(has_spoilers), 
      received_at: new Date().toISOString()
    };
    await rabbitChannel.sendToQueue(interactionsQueue, Buffer.from(JSON.stringify(message)), {
      persistent: true,
      contentType: "application/json",
      messageId: message.message_id
    });
    await rabbitChannel.waitForConfirms();
    response.status(202).json({ accepted: true, message_id: message.message_id });
  } catch (error) {
    next(error);
  }
});

// ── FEATURE: Votar reseña como Útil ──
app.post("/reviews/:review_id/vote", async (request, response, next) => {
  try {
    const state = await db.collection("system_state").findOne({ _id: "system_state" });
    if (!state || state.data_cleaned !== true || state.recommender_ready !== true) {
      return response.status(423).json({
        error: "System is not ready",
        detail: "Review votes are locked until data cleaning and recommendation indexing are complete"
      });
    }
    const { review_id } = request.params;
    const { user_id } = request.body;

    if (typeof user_id !== "string" || !/^usr_(\d{4})$/.test(user_id)) {
      return response.status(400).json({ error: "Invalid user_id" });
    }

    const votes = db.collection("review_votes");
    const existing = await votes.findOne({ review_id, user_id });

    if (existing) {
      await votes.deleteOne({ review_id, user_id });
      response.json({ voted: false });
    } else {
      await votes.insertOne({ review_id, user_id, created_at: new Date() });
      response.json({ voted: true });
    }
  } catch (error) {
    next(error);
  }
});

app.get("/audit/summary", async (_request, response, next) => {
  try {
    const summary = await db.collection("audit_logs").aggregate([
      { $group: { _id: "$category", count: { $sum: 1 } } },
      { $sort: { _id: 1 } }
    ]).toArray();
    response.json({ items: summary.map((item) => ({ category: item._id, count: item.count })) });
  } catch (error) {
    next(error);
  }
});

app.get("/audit/logs", async (request, response, next) => {
  try {
    const page = positiveInteger(request.query.page, 1);
    const limit = Math.min(positiveInteger(request.query.limit, 50), 500);
    const filter = request.query.category ? { category: String(request.query.category).slice(0, 100) } : {};
    const [items, total] = await Promise.all([
      db.collection("audit_logs").find(filter).sort({ timestamp: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("audit_logs").countDocuments(filter)
    ]);
    response.json({ page, limit, total, items });
  } catch (error) {
    next(error);
  }
});

app.get("/recommendations/:user_id", async (request, response) => {
  const startedAt = performance.now();
  const userId = request.params.user_id;
  const match = /^usr_(\d{4})$/.exec(userId);
  if (!match || Number.parseInt(match[1], 10) < 1 || Number.parseInt(match[1], 10) > 2000) {
    return response.status(400).json({ error: "user_id must be between usr_0001 and usr_2000" });
  }
  const limit = request.query.limit ? `?limit=${encodeURIComponent(String(request.query.limit))}` : "";
  try {
    const upstream = await fetch(
      `${recommendationUrl}/recommendations/${encodeURIComponent(userId)}${limit}`,
      { signal: AbortSignal.timeout(recommendationTimeoutMs) }
    );
    const body = await upstream.json().catch(() => ({ error: "Invalid recommendation service response" }));
    const timings = [
      upstream.headers.get("server-timing"),
      `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`
    ].filter(Boolean);
    response.set("Server-Timing", timings.join(", "));
    response.status(upstream.status).json(body);
  } catch (error) {
    console.error("Recommendation service request failed", error.message);
    response.set("Server-Timing", `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`);
    response.status(502).json({ error: "Recommendation service unavailable" });
  }
});


app.post("/chat", async (request, response) => {
  let messages;
  try {
    messages = normalizeChatMessages(request.body?.messages);
  } catch (error) {
    return response.status(error.statusCode || 400).json({ error: error.message });
  }

  if (!groqChatApiKey) {
    return response.status(503).json({ error: "El chat no está configurado. Añade GROQ_CHAT_API_KEY al archivo .env." });
  }

  let pageMovieId = null;
  if (request.body?.movieId !== undefined && request.body.movieId !== null) {
    if (typeof request.body.movieId !== "string" || !ObjectId.isValid(request.body.movieId)) {
      return response.status(400).json({ error: "movieId inválido" });
    }
    pageMovieId = new ObjectId(request.body.movieId);
  }

  let context;
  try {
    context = await buildCatalogContext(db, messages.at(-1).content, pageMovieId);
  } catch (error) {
    console.error("Chat catalog context failed", error.message);
    return response.status(500).json({ error: "No se pudo consultar el catálogo para responder." });
  }

  try {
    const answer = await requestGroqAnswer(
      groqChatApiKey,
      groqChatModel,
      messages,
      buildSystemPrompt(context)
    );
    return response.json({ answer });
  } catch (error) {
    console.error("Groq chat request failed", error.message);
    if (error.name === "TimeoutError") {
      return response.status(504).json({ error: "Groq tardó demasiado en responder. Inténtalo de nuevo." });
    }
    if (error.statusCode === 429) {
      return response.status(503).json({ error: "Se alcanzó el límite de Groq. Espera un momento e inténtalo de nuevo." });
    }
    if (error.statusCode === 404) {
      return response.status(502).json({ error: "El modelo de Groq configurado no está disponible. Revisa GROQ_CHAT_MODEL en .env." });
    }
    if (error.statusCode === 401 || error.statusCode === 403) {
      return response.status(503).json({ error: "Groq rechazó la clave. Revisa GROQ_CHAT_API_KEY en .env." });
    }
    return response.status(502).json({ error: "No se pudo obtener una respuesta del asistente." });
  }
});


// ── FEATURE: Identificar película por descripción ──
app.post("/identify", async (request, response) => {
  const startedAt = performance.now();
  try {
    const upstream = await fetch(`${recommendationUrl}/identify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(3000)
    });
    const body = await upstream.json().catch(() => ({ error: "Invalid response" }));
    response.set("Server-Timing", `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`);
    response.status(upstream.status).json(body);
  } catch (error) {
    console.error("Identify request failed", error.message);
    response.status(502).json({ error: "Recommendation service unavailable" });
  }
});

// ── FEATURE: Sandbox para probar el LLM en vivo (proxy) ──
app.post("/sandbox/impute", async (request, response) => {
  const startedAt = performance.now();
  try {
    const upstream = await fetch(`${recommendationUrl}/sandbox/impute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(15000)
    });
    const body = await upstream.json().catch(() => ({ error: "Invalid response" }));
    response.set("Server-Timing", `gateway;dur=${Number((performance.now() - startedAt).toFixed(3))}`);
    response.status(upstream.status).json(body);
  } catch (error) {
    console.error("Sandbox proxy failed", error.message);
    response.status(502).json({ error: "Recommendation service unavailable" });
  }
});

// ── FEATURE: Traducción multilingüe (proxy) ──
app.post("/translate", async (request, response) => {
  try {
    const upstream = await fetch(`${recommendationUrl}/translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(15000)
    });
    const body = await upstream.json().catch(() => ({ error: "Invalid response" }));
    response.status(upstream.status).json(body);
  } catch (error) {
    console.error("Translate proxy failed", error.message);
    response.status(502).json({ error: "Recommendation service unavailable" });
  }
});

// ── FEATURE: Sugerencias de películas faltantes ──
app.post("/suggestions", async (request, response, next) => {
  try {
    const { user_id, title, year, comment } = request.body || {};
    if (typeof user_id !== "string" || !/^usr_(\d{4})$/.test(user_id)) {
      return response.status(400).json({ error: "Invalid user_id" });
    }
    const userNumber = Number.parseInt(user_id.slice(4), 10);
    if (userNumber < 1 || userNumber > 2000) {
      return response.status(400).json({ error: "Invalid user_id" });
    }
    if (typeof title !== "string" || title.trim().length < 2 || title.length > 200) {
      return response.status(400).json({ error: "El título debe tener entre 2 y 200 caracteres" });
    }
    if (year !== undefined && (!Number.isInteger(year) || year < 1900 || year > 2026)) {
      return response.status(400).json({ error: "El año debe estar entre 1900 y 2026" });
    }
    const cleanComment = sanitizeComment(comment) || "";
    if (comment !== undefined && (typeof comment !== "string" || cleanComment.length > 1000)) {
      return response.status(400).json({ error: "Comentario inválido o demasiado largo" });
    }
    if (!rabbitChannel) return response.status(503).json({ error: "Message broker unavailable" });
    const suggestionId = new ObjectId().toHexString();
    const message = {
      schema_version: "1.0",
      suggestion_id: suggestionId,
      user_id,
      title: title.trim(),
      year: year || null,
      comment: cleanComment,
      received_at: new Date().toISOString()
    };
    await rabbitChannel.assertQueue("movie_suggestions", { durable: true });
    await rabbitChannel.sendToQueue("movie_suggestions", Buffer.from(JSON.stringify(message)), {
      persistent: true,
      contentType: "application/json",
      messageId: suggestionId
    });
    await rabbitChannel.waitForConfirms();
    response.status(202).json({ accepted: true, suggestion_id: suggestionId });
  } catch (error) {
    next(error);
  }
});

app.get("/suggestions/:id", async (request, response, next) => {
  try {
    const suggestion = await db.collection("movie_suggestions").findOne({ _id: request.params.id });
    if (!suggestion) return response.status(404).json({ error: "Suggestion not found" });
    response.json(suggestion);
  } catch (error) {
    next(error);
  }
});

app.get("/suggestions", async (request, response, next) => {
  try {
    const page = positiveInteger(request.query.page, 1);
    const limit = Math.min(positiveInteger(request.query.limit, 50), 200);
    const filter = request.query.status ? { status: String(request.query.status) } : {};
    const [items, total] = await Promise.all([
      db.collection("movie_suggestions").find(filter).sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("movie_suggestions").countDocuments(filter)
    ]);
    response.json({ page, limit, total, items });
  } catch (error) {
    next(error);
  }
});

app.use((error, _request, response, _next) => {
  console.error(error);
  response.status(500).json({ error: "Internal server error" });
});

async function start() {
  if (!mongoUri || !rabbitUri) throw new Error("MONGODB_URI and RABBITMQ_URI are required");
  await connectMongo();
  await connectRabbit();
  const port = Number.parseInt(process.env.PORT || "3000", 10);
  app.listen(port, "0.0.0.0", () => console.log(`Backend API listening on port ${port}`));
}

process.on("SIGTERM", async () => {
  if (rabbitChannel) await rabbitChannel.close().catch(() => { });
  if (rabbitConnection) await rabbitConnection.close().catch(() => { });
  if (mongoClient) await mongoClient.close().catch(() => { });
  process.exit(0);
});

start().catch((error) => {
  console.error("Fatal startup error", error);
  process.exit(1);
});