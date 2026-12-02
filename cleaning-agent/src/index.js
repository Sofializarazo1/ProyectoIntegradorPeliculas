const amqp = require("amqplib");
const { MongoClient, ObjectId } = require("mongodb");
const {
  createBatchPrompt,
  isDailyQuotaExceeded,
  isRequestTimeout,
  parseBatchRatings,
  splitIntoBatches
} = require("./rating-batch");

const mongoUri = process.env.MONGODB_URI;
const rabbitUri = process.env.RABBITMQ_URI;
const minMovies = Number(process.env.DATASET_MIN_MOVIES || 19800);
const minReviews = Number(process.env.DATASET_MIN_REVIEWS || 61400);
const provider = (process.env.LLM_PROVIDER || "gemini").toLowerCase();
const configuredConcurrency = Number.parseInt(process.env.CLEANING_CONCURRENT || "2", 10);
const concurrency = Number.isInteger(configuredConcurrency) && configuredConcurrency > 0
  ? Math.min(configuredConcurrency, 3)
  : 2;
const configuredBatchSize = Number.parseInt(process.env.LLM_BATCH_SIZE || "150", 10);
const llmBatchSize = Number.isInteger(configuredBatchSize) && configuredBatchSize > 0
  ? Math.min(configuredBatchSize, 150)
  : 150;
const configuredGeminiInterval = Number.parseInt(process.env.GEMINI_MIN_REQUEST_INTERVAL_MS || "12500", 10);
const geminiRequestIntervalMs = Number.isInteger(configuredGeminiInterval) && configuredGeminiInterval > 0
  ? configuredGeminiInterval
  : 12500;
const timeoutMs = Number(process.env.CLEANING_TIMEOUT_MS || 120000);
const preserveExistingData = process.env.MONGODB_PRESERVE_EXISTING_DATA === "true";
const apiKey = process.env.LLM_API_KEY || "";
const model = process.env.LLM_MODEL || "gemini-3.5-flash";
const llmApiUrl = process.env.LLM_API_URL || "";
const ollamaUrl = process.env.OLLAMA_URL || "http://host.docker.internal:11434/api/generate";
const supportedProviders = new Set(["none", "gemini", "openai", "openai-compatible", "ollama"]);

let mongoClient;
let db;
let rabbitConnection;
let rabbitChannel;
let lastGeminiRequestAt = 0;
let geminiRequestQueue = Promise.resolve();

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForGeminiRequestSlot() {
  const scheduledRequest = geminiRequestQueue.then(async () => {
    const delay = Math.max(0, lastGeminiRequestAt + geminiRequestIntervalMs - Date.now());
    if (delay > 0) await wait(delay);
    lastGeminiRequestAt = Date.now();
  });
  geminiRequestQueue = scheduledRequest.catch(() => {});
  await scheduledRequest;
}

function mongoIdString(value) {
  if (typeof value === "string") return value.toLowerCase();
  if (value && typeof value.toHexString === "function") return value.toHexString().toLowerCase();
  return null;
}

function removeAccents(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function normalizeTitleKey(value) {
  return removeAccents(String(value || "").toLowerCase()).replace(/[^\p{L}\p{N}]+/gu, "").trim();
}

function titleCase(value) {
  return String(value).trim().toLowerCase().replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}

function normalizeYear(value, released) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const match = value.match(/\b(\d{4})\b/);
    if (match) return Number.parseInt(match[1], 10);
  }
  if (released instanceof Date && !Number.isNaN(released.getTime())) {
    return released.getUTCFullYear();
  }
  return null;
}

function normalizeRuntime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value < 0 ? Math.abs(Math.trunc(value)) : Math.trunc(value);
  const match = String(value).match(/\d+/);
  if (!match) return null;
  const parsed = Number.parseInt(match[0], 10);
  return parsed < 0 ? Math.abs(parsed) : parsed;
}

function normalizeGenres(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((item) => String(item).split(/[\/|,]/)).map(titleCase).filter(Boolean))];
  }
  if (typeof value !== "string") return null;
  return [...new Set(value.split(/[\/|,]/).map(titleCase).filter(Boolean))];
}

function parseReviewDate(value, executionDate) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number") {
    const milliseconds = value < 100000000000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.getTime())) return date;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text.toLowerCase() === "yesterday") {
      const date = new Date(executionDate);
      date.setUTCDate(date.getUTCDate() - 1);
      return date;
    }
    const ddmmyyyy = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (ddmmyyyy) {
      const date = new Date(Date.UTC(Number(ddmmyyyy[3]), Number(ddmmyyyy[2]) - 1, Number(ddmmyyyy[1])));
      if (!Number.isNaN(date.getTime())) return date;
    }
    const iso = new Date(text);
    if (!Number.isNaN(iso.getTime())) return iso;
  }
  return executionDate;
}

function isSpam(comment) {
  if (typeof comment !== "string") return false;
  const text = comment.trim();
  const lower = text.toLowerCase();
  const spamWords = new Set(["...", "???", "1234", "none", "ok", "idk", "asdf", "nice", "good", "movie"]);
  if (!text || spamWords.has(lower)) return true;
  if (text.length < 3) return true;
  if (!/[A-Za-z]/.test(text)) return true;
  if (/^(.)\1{4,}$/.test(text)) return true;
  return false;
}

function completeness(movie) {
  const fields = ["plot", "fullplot", "genres", "runtime", "rated", "cast", "directors", "writers", "countries", "languages", "poster", "imdb"];
  return fields.reduce((sum, field) => sum + (movie[field] !== null && movie[field] !== undefined ? 1 : 0), 0);
}

async function addAudit(category, collection, documentId, field, before, after, rule, extras = {}) {
  await db.collection("audit_logs").insertOne({
    _id: new ObjectId(),
    category,
    collection,
    document_id: documentId,
    field,
    before,
    after,
    rule,
    timestamp: new Date(),
    ...extras
  });
}

async function quarantine(collectionName, document, reason) {
  const quarantined = { ...document, quarantine_reason: reason, quarantined_at: new Date() };
  await db.collection("quarantine_reviews").replaceOne(
    { _id: document._id },
    quarantined,
    { upsert: true }
  );
  await db.collection(collectionName).deleteOne({ _id: document._id });
}

async function connectMongo(attempt = 1) {
  try {
    mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    db = mongoClient.db();
    console.log("MongoDB connected");
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.log(`MongoDB unavailable; retrying in ${delay}ms: ${error.message}`);
    await wait(delay);
    return connectMongo(attempt + 1);
  }
}

async function connectRabbit(attempt = 1) {
  try {
    rabbitConnection = await amqp.connect(rabbitUri);
    rabbitChannel = await rabbitConnection.createConfirmChannel();
    await rabbitChannel.assertExchange("dcic.events", "topic", { durable: true });
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.log(`RabbitMQ unavailable; retrying in ${delay}ms: ${error.message}`);
    await wait(delay);
    return connectRabbit(attempt + 1);
  }
}

async function waitForImport() {
  for (let attempt = 1; attempt <= 60; attempt++) {
    const [movieCount, reviewCount] = await Promise.all([
      db.collection("movies").countDocuments(),
      db.collection("reviews").countDocuments()
    ]);
    if (movieCount >= minMovies && reviewCount >= minReviews) {
      console.log(`Import verified: ${movieCount} movies, ${reviewCount} reviews`);
      return;
    }
    console.log(`Waiting for import (${movieCount}/${minMovies} movies, ${reviewCount}/${minReviews} reviews)`);
    await wait(5000);
  }
  throw new Error("Dataset import did not reach minimum counts");
}

function localLexiconRating(comment) {
  const text = String(comment || "").toLowerCase();
  const positive = ["love", "excellent", "amazing", "great", "best", "wonderful", "enjoy", "favorite", "good", "fun", "brilliant"];
  const negative = ["hate", "awful", "terrible", "worst", "boring", "bad", "poor", "waste", "horrible", "disappoint"];
  const starMatch = text.match(/([1-5])\s*[- ]?\s*star/);
  if (starMatch) return { rating: Number(starMatch[1]), justification: "The review explicitly mentions a 1-to-5-star rating." };
  const positiveHits = positive.filter((word) => text.includes(word)).length;
  const negativeHits = negative.filter((word) => text.includes(word)).length;
  if (positiveHits > negativeHits) return { rating: positiveHits >= 3 ? 5 : 4, justification: "Local lexicon found mainly positive sentiment." };
  if (negativeHits > positiveHits) return { rating: negativeHits >= 3 ? 1 : 2, justification: "Local lexicon found mainly negative sentiment." };
  return { rating: 3, justification: "Local lexicon found neutral or insufficient sentiment." };
}

async function requestWithTimeout(url, options) {
  if (provider === "gemini") await waitForGeminiRequestSlot();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function llmRetryDelay(response, attempt, errorMessage = "") {
  const retryAfter = response?.headers?.get("retry-after");
  const hasRetryAfter = typeof retryAfter === "string" && retryAfter.trim().length > 0;
  const retryAfterSeconds = hasRetryAfter ? Number(retryAfter) : Number.NaN;
  const retryAfterDate = hasRetryAfter ? Date.parse(retryAfter) : Number.NaN;
  let serverDelay = Number.isFinite(retryAfterSeconds)
    ? retryAfterSeconds * 1000
    : (Number.isNaN(retryAfterDate) ? null : retryAfterDate - Date.now());
  if (serverDelay === null && errorMessage) {
    const retryIn = errorMessage.match(/retry in\s+((?:[\d.]+h)?(?:[\d.]+m)?[\d.]+s)\b/i);
    if (retryIn) {
      serverDelay = [...retryIn[1].matchAll(/([\d.]+)(h|m|s)/gi)]
        .reduce((total, [, value, unit]) => {
          const multiplier = unit.toLowerCase() === "h" ? 3600000 : unit.toLowerCase() === "m" ? 60000 : 1000;
          return total + Number(value) * multiplier;
        }, 0);
    } else {
      const shortRetryIn = errorMessage.match(/retry in\s+([\d.]+)\s*(ms|milliseconds|s|sec|seconds)\b/i);
      if (shortRetryIn) {
        const duration = Number(shortRetryIn[1]);
        serverDelay = /^m/i.test(shortRetryIn[2]) ? duration : duration * 1000;
      }
    }
  }
  const delay = serverDelay === null
    ? Math.min(1000 * (2 ** attempt), 30000)
    : Math.min(Math.max(serverDelay, 0), 60000);
  return delay + Math.floor(Math.random() * 250);
}

async function requestLlmWithRetry(url, options) {
  const maxRetries = 4;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response;
    try {
      response = await requestWithTimeout(url, options);
    } catch (error) {
      if (isRequestTimeout(error)) {
        throw new Error(`LLM request timed out after ${timeoutMs}ms; retry skipped to avoid duplicate provider requests`);
      }
      if (attempt === maxRetries) throw error;
      const delay = llmRetryDelay(null, attempt);
      console.warn(`LLM request failed; retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
      await wait(delay);
      continue;
    }
    if (response.ok) return response;
    const errorPayload = await response.json().catch(() => null);
    const errorMessage = typeof errorPayload?.error?.message === "string"
      ? errorPayload.error.message
      : "";
    const retryableStatus = response.status === 429 || response.status >= 500;
    const dailyQuotaExceeded = isDailyQuotaExceeded(response.status, errorMessage);
    if (dailyQuotaExceeded || !retryableStatus || attempt === maxRetries) {
      const detail = errorMessage ? `: ${errorMessage}` : "";
      throw new Error(`LLM returned ${response.status}${detail}`);
    }
    const delay = llmRetryDelay(response, attempt, errorMessage);
    console.warn(`LLM returned ${response.status}; retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
    await wait(delay);
  }
  throw new Error("LLM request retries exhausted");
}

async function llmRatingsBatch(reviews) {
  const prompt = createBatchPrompt(reviews);
  let response;
  if (provider === "gemini") {
    response = await requestLlmWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                ratings: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      index: { type: "INTEGER" },
                      rating: { type: "INTEGER" },
                      justification: { type: "STRING" }
                    },
                    required: ["index", "rating", "justification"]
                  }
                }
              },
              required: ["ratings"]
            },
            temperature: 0
          }
        })
      }
    );
  } else if (provider === "openai" || provider === "openai-compatible") {
    const endpoint = llmApiUrl || (provider === "openai" ? "https://api.openai.com/v1/chat/completions" : "");
    if (!endpoint) throw new Error("LLM_API_URL is required for openai-compatible");
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const body = {
      model,
      messages: [{ role: "user", content: prompt }]
    };
    if (provider === "openai") body.response_format = { type: "json_object" };
    response = await requestLlmWithRetry(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
  } else if (provider === "ollama") {
    response = await requestLlmWithRetry(ollamaUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, format: "json", stream: false })
    });
  } else {
    throw new Error(`Unsupported LLM_PROVIDER: ${provider}`);
  }
  if (!response.ok) throw new Error(`LLM returned ${response.status}`);
  const data = await response.json();
  let text;
  if (provider === "gemini") text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  else if (provider === "openai" || provider === "openai-compatible") text = data?.choices?.[0]?.message?.content;
  else text = data?.response;
  return parseBatchRatings(text, reviews.length).map((result, index) => ({
    ...result,
    review: reviews[index],
    provider,
    method: "llm",
    model
  }));
}

async function mapWithConcurrency(items, worker, workerCount = concurrency) {
  let index = 0;
  async function runner() {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(workerCount, items.length) }, runner));
}

async function saveRatingImputation(review, result) {
  const documentId = mongoIdString(review._id) || String(review._id);
  const before = review.rating === undefined ? null : review.rating;
  await db.collection("reviews").updateOne({ _id: review._id }, { $set: { rating: result.rating } });
  await addAudit(
    "rating_imputation",
    "reviews",
    documentId,
    "rating",
    before,
    result.rating,
    result.method === "llm" ? "llm_sentiment_imputation" : "explicit_local_lexicon",
    {
      llm_justification: result.justification,
      provider: result.provider,
      method: result.method,
      model: result.model,
      fallback_reason: result.fallback_reason
    }
  );
}

async function cleanMovies() {
  const movies = await db.collection("movies").find({}).toArray();
  const groups = new Map();
  for (const movie of movies) {
    const year = normalizeYear(movie.year, movie.released);
    const key = `${normalizeTitleKey(movie.title)}|${year === null ? "unknown" : year}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(movie);
  }
  for (const group of groups.values()) {
    const canonical = [...group].sort((left, right) => completeness(right) - completeness(left))[0];
    for (const movie of group) {
      if (movie._id.equals(canonical._id)) continue;
      await db.collection("reviews").updateMany(
        { movie_id: movie._id },
        { $set: { movie_id: canonical._id } }
      );
      await addAudit("deduplication", "reviews", canonical._id.toHexString(), "movie_id", movie._id.toHexString(), canonical._id.toHexString(), "duplicate_movie_reassignment");
      await db.collection("movies").deleteOne({ _id: movie._id });
      await addAudit("deduplication", "movies", movie._id.toHexString(), "_id", movie._id.toHexString(), canonical._id.toHexString(), "keep_complete_canonical");
    }
  }

  const cleanedMovies = await db.collection("movies").find({}).toArray();
  for (const movie of cleanedMovies) {
    const update = {};
    const year = normalizeYear(movie.year, movie.released);
    if (typeof movie.year !== "number" || movie.year !== year) {
      update.year = year;
      await addAudit("year", "movies", movie._id.toHexString(), "year", movie.year, year, "four_digit_year_or_released_year");
    }
    const runtime = normalizeRuntime(movie.runtime);
    if (movie.runtime !== runtime) {
      update.runtime = runtime;
      await addAudit("runtime", "movies", movie._id.toHexString(), "runtime", movie.runtime, runtime, "absolute_number_minutes");
    }
    const genres = normalizeGenres(movie.genres);
    if (!Array.isArray(movie.genres) || JSON.stringify(movie.genres) !== JSON.stringify(genres)) {
      update.genres = genres;
      await addAudit("genres", "movies", movie._id.toHexString(), "genres", movie.genres, genres, "split_trim_titlecase");
    }
    if (Object.keys(update).length) await db.collection("movies").updateOne({ _id: movie._id }, { $set: update });
  }
  await db.collection("movies").createIndex({ title: 1 });
  await db.collection("movies").createIndex({ year: 1 });
}

async function cleanReviews(executionDate) {
  const reviews = await db.collection("reviews").find({}).toArray();
  const movieIds = new Set((await db.collection("movies").find({}, { projection: { _id: 1 } }).toArray())
    .map((movie) => mongoIdString(movie._id))
    .filter(Boolean));
  for (const review of reviews) {
    const movieId = mongoIdString(review.movie_id);
    if (!movieId || !movieIds.has(movieId)) {
      const category = movieId ? "orphan_review" : "invalid_movie_id";
      const reason = movieId ? "orphan_movie_id" : "invalid_movie_id";
      await quarantine("reviews", review, reason);
      await addAudit(category, "reviews", review._id.toHexString(), "movie_id", review.movie_id, null, "remove_orphan_to_quarantine");
      continue;
    }
    if (typeof review.user_id !== "string" || !/^usr_(0?[0-9]{1,4})$/.test(review.user_id)) {
      await quarantine("reviews", review, "invalid_user_id");
      await addAudit("invalid_user", "reviews", review._id.toHexString(), "user_id", review.user_id, null, "invalid_user_range");
      continue;
    }
    const userNumber = Number.parseInt(review.user_id.slice(4), 10);
    if (userNumber < 1 || userNumber > 2000) {
      await quarantine("reviews", review, "invalid_user_id");
      await addAudit("invalid_user", "reviews", review._id.toHexString(), "user_id", review.user_id, null, "invalid_user_range");
      continue;
    }
    if (isSpam(review.comment)) {
      await quarantine("reviews", review, "spam_comment");
      await addAudit("spam_comment", "reviews", review._id.toHexString(), "comment", review.comment, null, "configurable_spam_and_heuristics");
    }
  }

  const remaining = await db.collection("reviews").find({}).toArray();
  for (const review of remaining) {
    const update = {};
    const normalizedDate = parseReviewDate(review.date, executionDate);
    if (!(review.date instanceof Date) || review.date.getTime() !== normalizedDate.getTime()) {
      update.date = normalizedDate;
      await addAudit("review_date", "reviews", review._id.toHexString(), "date", review.date, normalizedDate, "dd_mm_yyyy_fallback_iso");
    }
    if (typeof review.rating === "string" && /^\d+$/.test(review.rating)) {
      update.rating = Number.parseInt(review.rating, 10);
    }
    if (typeof update.rating === "number" && update.rating >= 1 && update.rating <= 5) {
      await addAudit("rating_string", "reviews", review._id.toHexString(), "rating", review.rating, update.rating, "numeric_string_to_integer");
    }
    if (Object.keys(update).length) await db.collection("reviews").updateOne({ _id: review._id }, { $set: update });
  }

  const byVote = new Map();
  const datedReviews = await db.collection("reviews").find({}).sort({ date: -1 }).toArray();
  for (const review of datedReviews) {
    const movieId = mongoIdString(review.movie_id);
    if (!movieId) throw new Error(`Review ${review._id.toHexString()} has an invalid movie_id after validation`);
    const key = `${review.user_id}|${movieId}`;
    if (!byVote.has(key)) {
      byVote.set(key, review);
      continue;
    }
    await quarantine("reviews", review, "duplicate_user_movie_vote");
    await addAudit("duplicate_vote", "reviews", review._id.toHexString(), "movie_id,user_id", key, key, "keep_most_recent_vote");
  }

  const needingRating = await db.collection("reviews").find({
    $or: [
      { rating: null },
      { rating: { $exists: false } },
      { rating: { $type: "string" } },
      { rating: { $lt: 1 } },
      { rating: { $gt: 5 } }
    ]
  }).toArray();
  if (provider === "none") {
    await mapWithConcurrency(needingRating, async (review) => {
      const localResult = localLexiconRating(review.comment);
      await saveRatingImputation(review, {
        ...localResult,
        provider: "local-lexicon",
        method: "local_lexicon",
        model: null,
        fallback_reason: "LLM_PROVIDER is explicitly set to none"
      });
    });
  } else {
    const batches = splitIntoBatches(needingRating, llmBatchSize);
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      console.log(`Inferring ratings with LLM batch ${batchIndex + 1}/${batches.length} (${batch.length} reviews)`);
      const results = await llmRatingsBatch(batch);
      for (const result of results) {
        await saveRatingImputation(result.review, result);
      }
    }
  }

  await db.collection("reviews").createIndex({ movie_id: 1 });
  await db.collection("reviews").createIndex({ user_id: 1 });
  await db.collection("reviews").createIndex({ movie_id: 1, user_id: 1 });
}

async function main() {
  if (!mongoUri || !rabbitUri) throw new Error("MONGODB_URI and RABBITMQ_URI are required");
  if (!supportedProviders.has(provider)) throw new Error(`Unsupported LLM_PROVIDER: ${provider}`);
  if ((provider === "gemini" || provider === "openai") && !apiKey) {
    throw new Error(`LLM_API_KEY is required when LLM_PROVIDER=${provider}`);
  }
  if (provider === "openai-compatible" && !llmApiUrl) {
    throw new Error("LLM_API_URL is required when LLM_PROVIDER=openai-compatible");
  }
  console.log(`Rating inference configured: provider=${provider}, model=${model}, api_key=${apiKey ? "configured" : "not configured"}, batch_size=${llmBatchSize}, request_interval_ms=${provider === "gemini" ? geminiRequestIntervalMs : "n/a"}`);
  await connectMongo();
  await connectRabbit();
  const stateCollection = db.collection("system_state");
  const initialState = await stateCollection.findOne({ _id: "system_state" });
  if (preserveExistingData) {
    if (initialState?.data_cleaned !== true) {
      throw new Error("Preserving existing MongoDB data requires system_state.data_cleaned=true; cleaning was not started");
    }
  }
  const cleaningWasStarted = initialState?.cleaning_started_at instanceof Date &&
    !Number.isNaN(initialState.cleaning_started_at.getTime());
  if (initialState?.data_cleaned !== true && !cleaningWasStarted) {
    await waitForImport();
  }
  const state = await stateCollection.findOne({ _id: "system_state" });
  if (state && state.data_cleaned === true) {
    console.log("Warm Start: cleaning already complete; emitting confirmation");
    await stateCollection.updateOne(
      { _id: "system_state" },
      { $set: { cleaning_status: "done", recommender_ready: false } }
    );
    await rabbitChannel.publish("dcic.events", "data.cleaned", Buffer.from(JSON.stringify({
      schema_version: "1.0",
      event: "data.cleaned",
      emitted_at: new Date().toISOString()
    })), { persistent: true, contentType: "application/json" });
    await rabbitChannel.waitForConfirms();
    return;
  }
  await stateCollection.updateOne(
    { _id: "system_state" },
    { $set: { cleaning_status: "running", cleaning_started_at: new Date(), data_cleaned: false } },
    { upsert: true }
  );
  try {
    const executionDate = new Date();
    await cleanMovies();
    await cleanReviews(executionDate);
    await stateCollection.updateOne(
      { _id: "system_state" },
      { $set: { cleaning_status: "done", data_cleaned: true, cleaning_finished_at: new Date(), recommender_ready: false } }
    );
    await rabbitChannel.publish("dcic.events", "data.cleaned", Buffer.from(JSON.stringify({
      schema_version: "1.0",
      event: "data.cleaned",
      emitted_at: new Date().toISOString()
    })), { persistent: true, contentType: "application/json" });
    await rabbitChannel.waitForConfirms();
    console.log("Cleaning complete: data.cleaned emitted");
  } catch (error) {
    await stateCollection.updateOne(
      { _id: "system_state" },
      { $set: { cleaning_status: "failed", cleaning_finished_at: new Date(), data_cleaned: false } }
    );
    console.error("Cleaning failed", error);
    throw error;
  }
}

main().then(async () => {
  await wait(1000);
}).catch(async (error) => {
  console.error(error);
  process.exit(1);
});
