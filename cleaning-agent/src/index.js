const amqp = require("amqplib");
const { MongoClient, ObjectId } = require("mongodb");
const { splitIntoBatches } = require("./rating-batch");
const { buildProviderConfigs, createBatchInference } = require("./llm-client");
const { buildRatingStatistics, imputeStatistically } = require("./rating-statistics");
const { runAgenticImputation } = require("./rating-agent");

const mongoUri = process.env.MONGODB_URI;
const rabbitUri = process.env.RABBITMQ_URI;
const minMovies = Number(process.env.DATASET_MIN_MOVIES || 19800);
const minReviews = Number(process.env.DATASET_MIN_REVIEWS || 61400);
const provider = (process.env.LLM_PROVIDER || "gemini").toLowerCase();
const configuredBatchSize = Number.parseInt(process.env.LLM_BATCH_SIZE || "12", 10);
const llmBatchSize = Number.isInteger(configuredBatchSize)
  ? Math.min(Math.max(configuredBatchSize, 10), 15)
  : 12;
const timeoutMs = Number(process.env.CLEANING_TIMEOUT_MS || 120000);
const preserveExistingData = process.env.MONGODB_PRESERVE_EXISTING_DATA === "true";
const configuredMinimumStatisticalHistory = Number.parseInt(process.env.STATISTICAL_MIN_HISTORY || "3", 10);
const minimumStatisticalHistory = Number.isInteger(configuredMinimumStatisticalHistory)
  ? Math.max(3, configuredMinimumStatisticalHistory)
  : 3;
const configuredMaximumStatisticalStandardDeviation = Number(process.env.STATISTICAL_MAX_STDDEV || 1);
const maximumStatisticalStandardDeviation = Number.isFinite(configuredMaximumStatisticalStandardDeviation) &&
  configuredMaximumStatisticalStandardDeviation >= 0
  ? configuredMaximumStatisticalStandardDeviation
  : 1;
const providers = buildProviderConfigs(process.env);
const inferBatchForRun = createBatchInference(providers, { timeoutMs });

let mongoClient;
let db;
let rabbitConnection;
let rabbitChannel;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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

function normalizeTitle(value) {
  const normalized = String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
  return normalized || null;
}

function normalizeYear(value, released) {
  const isPlausibleYear = (year) => Number.isInteger(year) && year >= 1888 && year <= 2100;
  if (typeof value === "number" && isPlausibleYear(value)) return value;
  if (typeof value === "string") {
    const match = value.match(/\b(\d{4})\b/);
    if (match) {
      const year = Number.parseInt(match[1], 10);
      if (isPlausibleYear(year)) return year;
    }
  }
  if (released instanceof Date && !Number.isNaN(released.getTime())) {
    const year = released.getUTCFullYear();
    if (isPlausibleYear(year)) return year;
  }
  return null;
}

function normalizeRuntime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    const runtime = Math.abs(Math.trunc(value));
    return runtime > 0 ? runtime : null;
  }
  const match = String(value).match(/\d+/);
  if (!match) return null;
  const parsed = Number.parseInt(match[0], 10);
  return parsed > 0 ? parsed : null;
}

function normalizeGenres(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((item) => String(item).split(/[\/|,]/)).map(titleCase).filter(Boolean))];
  }
  if (typeof value !== "string") return [];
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

const ratingNeedsImputationFilter = {
  $or: [
    { rating: null },
    { rating: { $exists: false } },
    { rating: { $type: "string" } },
    { rating: { $lt: 1 } },
    { rating: { $gt: 5 } }
  ]
};

async function ensureRatingImputationAudit(review, imputation) {
  const documentId = mongoIdString(review._id) || String(review._id);
  const before = Object.prototype.hasOwnProperty.call(imputation, "before")
    ? imputation.before
    : (review.rating === undefined ? null : review.rating);
  const rule = imputation.method === "llm"
    ? "llm_sentiment_imputation"
    : imputation.method === "agentic_llm"
      ? "agentic_llm_sentiment_imputation"
      : imputation.method === "statistical"
        ? "historical_statistical_imputation"
        : "explicit_local_lexicon";
  await db.collection("audit_logs").updateOne(
    { category: "rating_imputation", document_id: documentId, method: imputation.method },
    {
      $set: {
        category: "rating_imputation",
        collection: "reviews",
        document_id: documentId,
        field: "rating",
        before,
        after: imputation.rating,
        rule,
        timestamp: new Date(),
        llm_justification: imputation.justification,
        imputation_reason: imputation.justification,
        confidence: imputation.confidence,
        provider: imputation.provider,
        method: imputation.method,
        model: imputation.model,
        fallback_reason: imputation.fallback_reason,
        verification: imputation.verification || null,
        attempts: imputation.attempts || null
      },
      $setOnInsert: { _id: new ObjectId() }
    },
    { upsert: true }
  );
}

async function saveRatingImputation(review, result) {
  const imputation = {
    before: review.rating === undefined ? null : review.rating,
    rating: result.rating,
    justification: result.justification || result.reason,
    confidence: result.confidence || null,
    provider: result.provider,
    method: result.method,
    model: result.model || null,
    fallback_reason: result.fallback_reason || null,
    verification: result.verification || null,
    attempts: result.attempts || null
  };
  const update = await db.collection("reviews").updateOne(
    { _id: review._id, ...ratingNeedsImputationFilter },
    { $set: { rating: imputation.rating, rating_imputation: imputation } }
  );
  if (update.matchedCount === 0) return false;
  await ensureRatingImputationAudit(review, imputation);
  return true;
}

async function recoverRatingImputationAudits() {
  const imputedReviews = await db.collection("reviews")
    .find({ rating_imputation: { $exists: true } })
    .toArray();
  for (const review of imputedReviews) {
    await ensureRatingImputationAudit(review, review.rating_imputation);
  }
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
    const title = normalizeTitle(movie.title);
    if (title !== movie.title) {
      update.title = title;
      await addAudit("title", "movies", movie._id.toHexString(), "title", movie.title, title, "normalize_unicode_whitespace");
    }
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

  await recoverRatingImputationAudits();
  const [movies, validRatings, needingRating] = await Promise.all([
    db.collection("movies").find({}, {
      projection: { _id: 1, title: 1, genres: 1 }
    }).toArray(),
    db.collection("reviews").find({
      rating: { $gte: 1, $lte: 5 },
      rating_imputation: { $exists: false }
    }, {
      projection: { user_id: 1, movie_id: 1, rating: 1 }
    }).toArray(),
    db.collection("reviews").find(ratingNeedsImputationFilter).toArray()
  ]);
  const moviesById = new Map(movies.map((movie) => [mongoIdString(movie._id), movie]));
  const statistics = buildRatingStatistics(validRatings);
  const ambiguousRatings = [];
  let statisticalImputations = 0;
  for (const review of needingRating) {
    const statisticalResult = imputeStatistically(review, statistics, {
      minimumHistory: minimumStatisticalHistory,
      maximumStandardDeviation: maximumStatisticalStandardDeviation
    });
    if (statisticalResult) {
      if (await saveRatingImputation(review, statisticalResult)) statisticalImputations += 1;
    } else {
      ambiguousRatings.push(review);
    }
  }
  console.log(`Rating prefilter: ${statisticalImputations} statistical imputations; ${ambiguousRatings.length} ambiguous reviews remain`);

  if (provider === "none") {
    for (const review of ambiguousRatings) {
      const localResult = localLexiconRating(review.comment);
      await saveRatingImputation(review, {
        ...localResult,
        provider: "local-lexicon",
        method: "local_lexicon",
        model: null,
        fallback_reason: "LLM_PROVIDER is explicitly set to none"
      });
    }
  } else {
    if (ambiguousRatings.length > 0 && providers.length === 0) {
      for (const review of ambiguousRatings) {
        const localResult = localLexiconRating(review.comment);
        await saveRatingImputation(review, {
          ...localResult,
          provider: "local-lexicon",
          method: "local_lexicon",
          model: null,
          fallback_reason: "LLM_PROVIDER is configured but no provider has credentials"
        });
      }
      ambiguousRatings.length = 0;
    }
    const batches = splitIntoBatches(ambiguousRatings, llmBatchSize);
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const reviewById = new Map();
      const records = batch.map((review, reviewIndex) => {
        const movie = moviesById.get(mongoIdString(review.movie_id));
        const id = `r${reviewIndex + 1}`;
        reviewById.set(id, review);
        return {
          id,
          user_id: review.user_id,
          item_id: mongoIdString(review.movie_id),
          item_title: movie?.title || "",
          categories: Array.isArray(movie?.genres) ? movie.genres : [],
          review: review.comment || ""
        };
      });
      console.log(`Agentic imputation batch ${batchIndex + 1}/${batches.length} (${batch.length} reviews)`);
      const results = await runAgenticImputation(records, inferBatchForRun, { maxAttempts: 3 });
      for (const result of results) {
        const review = reviewById.get(result.id);
        if (!review) continue;
        if (result.accepted) {
          await saveRatingImputation(review, {
            rating: result.imputed_rating,
            confidence: result.confidence,
            justification: result.reason,
            provider: "agentic",
            method: "agentic_llm",
            model: "generator+verifier",
            verification: result.verification,
            attempts: result.attempts
          });
        } else {
          await addAudit("rating_human_review", "reviews", review._id.toHexString(), "rating", review.rating, null, "agentic_rejected", {
            justification: result.reason,
            verification: result.verification,
            attempts: result.attempts
          });
        }
      }
    }
  }

  await db.collection("reviews").createIndex({ movie_id: 1 });
  await db.collection("reviews").createIndex({ user_id: 1 });
  await db.collection("reviews").createIndex({ movie_id: 1, user_id: 1 });
}

async function main() {
  if (!mongoUri || !rabbitUri) throw new Error("MONGODB_URI and RABBITMQ_URI are required");
  console.log(`Rating inference configured: strategy=${provider === "none" ? "explicit local lexicon" : "agentic LLM (generator+verifier)"}, providers=${providers.map((item) => item.name).join(",") || "none"}, batch_size=${llmBatchSize}, timeout_ms=${timeoutMs}`);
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