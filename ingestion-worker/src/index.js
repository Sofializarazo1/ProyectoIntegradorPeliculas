const amqp = require("amqplib");
const { MongoClient, ObjectId } = require("mongodb");

const mongoUri = process.env.MONGODB_URI;
const rabbitUri = process.env.RABBITMQ_URI;
const queueName = process.env.RABBITMQ_USER_INTERACTIONS_QUEUE || "user_interactions";

let mongoClient;
let db;
let rabbitConnection;
let rabbitChannel;

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function connectMongo(attempt = 1) {
  try {
    mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    db = mongoClient.db();
    console.log("MongoDB connected");
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.error(`MongoDB unavailable; retrying in ${delay}ms`, error.message);
    await wait(delay);
    return connectMongo(attempt + 1);
  }
}

async function connectRabbit(attempt = 1) {
  try {
    rabbitConnection = await amqp.connect(rabbitUri);
    rabbitChannel = await rabbitConnection.createConfirmChannel();
  } catch (error) {
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    console.error(`RabbitMQ unavailable; retrying in ${delay}ms`, error.message);
    await wait(delay);
    return connectRabbit(attempt + 1);
  }
}

function validMessage(message) {
  if (!message || message.schema_version !== "1.0") return "Unsupported or missing message schema";
  if (typeof message.message_id !== "string") return "Missing message_id";
  if (typeof message.user_id !== "string" || !/^usr_(\d{4})$/.test(message.user_id)) return "Invalid user_id";
  const userNumber = Number.parseInt(message.user_id.slice(4), 10);
  if (userNumber < 1 || userNumber > 2000) return "Invalid user_id";
  if (typeof message.movie_id !== "string" || !ObjectId.isValid(message.movie_id)) return "Invalid movie_id";
  if (message.rating !== undefined && (!Number.isInteger(message.rating) || message.rating < 1 || message.rating > 5)) return "Invalid rating";
  if (message.comment !== undefined && typeof message.comment !== "string") return "Invalid comment";
  if (typeof message.comment === "string" && message.comment.length > 1000) return "Comment too long";
  if (message.rating === undefined && (!message.comment || message.comment.trim().length === 0)) return "Missing interaction";
  return null;
}

async function processMessage(message) {
  const processed = await db.collection("processed_interactions").findOne({ _id: message.message_id });
  const movieId = new ObjectId(message.movie_id);
  if (!processed) {
    const movie = await db.collection("movies").findOne({ _id: movieId });
    if (!movie) throw new PermanentMessageError("Movie does not exist");
    const now = new Date();
    const update = {
      user_id: message.user_id,
      movie_id: movieId,
      date: now,
      has_spoilers: message.has_spoilers || false
    };
    if (message.rating !== undefined) update.rating = message.rating;
    if (message.comment !== undefined) update.comment = message.comment;

    if (message.rating || message.comment) {
      await db.collection("watchlist").deleteOne({ user_id: message.user_id, movie_id: movieId });
    }

    await db.collection("reviews").updateOne(
      { user_id: message.user_id, movie_id: movieId },
      {
        $set: update,
        $setOnInsert: { _id: new ObjectId(), created_at: now }
      },
      { upsert: true }
    );

    await db.collection("processed_interactions").insertOne({
      _id: message.message_id,
      user_id: message.user_id,
      movie_id: movieId,
      processed_at: now
    });

    if (message.rating !== undefined) {
      const aggregate = await db.collection("reviews").aggregate([
        { $match: { movie_id: movieId, rating: { $gte: 1, $lte: 5 } } },
        { $group: { _id: "$movie_id", rating_average: { $avg: "$rating" }, interaction_count: { $sum: 1 } } }
      ]).toNext();
      await db.collection("movies").updateOne(
        { _id: movieId },
        {
          $set: {
            interaction_count: aggregate?.interaction_count || 0,
            rating_average: aggregate?.rating_average || 0,
            last_interaction_at: now
          }
        }
      );
    }
  }
  return {
    event: "user.interaction.persisted",
    message_id: message.message_id,
    user_id: message.user_id,
    movie_id: message.movie_id,
    rating: message.rating ?? null,
    persisted_at: new Date().toISOString()
  };
}

class PermanentMessageError extends Error { }

async function main() {
  if (!mongoUri || !rabbitUri) throw new Error("MONGODB_URI and RABBITMQ_URI are required");
  await connectMongo();
  await connectRabbit();
  await db.collection("processed_interactions").createIndex({ processed_at: 1 });
  await rabbitChannel.assertExchange("dcic.events", "topic", { durable: true });
  await rabbitChannel.assertQueue(queueName, {
    durable: true,
    deadLetterExchange: "",
    deadLetterRoutingKey: `${queueName}.dlq`
  });
  await rabbitChannel.assertQueue(`${queueName}.dlq`, { durable: true });
  await rabbitChannel.prefetch(10);
  await rabbitChannel.consume(queueName, async (delivery) => {
    if (!delivery) return;
    try {
      const message = JSON.parse(delivery.content.toString("utf8"));
      const validationError = validMessage(message);
      if (validationError) throw new PermanentMessageError(validationError);
      const event = await processMessage(message);
      rabbitChannel.publish("dcic.events", "user.interaction.persisted", Buffer.from(JSON.stringify(event)), {
        persistent: true,
        contentType: "application/json",
        messageId: message.message_id
      });
      await rabbitChannel.waitForConfirms();
      rabbitChannel.ack(delivery);
      console.log(`Processed interaction ${message.message_id}`);
    } catch (error) {
      if (error instanceof PermanentMessageError || error instanceof SyntaxError) {
        rabbitChannel.nack(delivery, false, false);
        console.error("Permanent message sent to DLQ", error.message);
      } else {
        rabbitChannel.nack(delivery, false, true);
        console.error("Transient error; message requeued", error.message);
      }
    }
  }, { noAck: false });

  // ── FEATURE: Consumer de sugerencias de películas ──
  const suggestionsQueue = "movie_suggestions";
  await rabbitChannel.assertQueue(suggestionsQueue, { durable: true });
  await rabbitChannel.consume(suggestionsQueue, async (delivery) => {
    if (!delivery) return;
    try {
      const message = JSON.parse(delivery.content.toString("utf8"));
      if (message.schema_version !== "1.0") throw new Error("Invalid schema");
      // Validar que la película no exista (fuzzy match: mismo título + año)
      const escapedTitle = String(message.title).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const existing = await db.collection("movies").findOne({
        title: { $regex: `^${escapedTitle}$`, $options: "i" },
        ...(message.year ? { year: message.year } : {})
      });
      let status = "pending";
      let reason = "Pendiente de revisión";
      if (existing) {
        status = "rejected";
        reason = `Ya existe: ${existing.title} (${existing.year})`;
      }
      const suggestion = {
        _id: message.suggestion_id,
        user_id: message.user_id,
        title: message.title,
        year: message.year || null,
        comment: message.comment,
        status,
        reason,
        matched_movie_id: existing?._id?.toString() || null,
        created_at: new Date(message.received_at || Date.now()),
        processed_at: new Date()
      };
      await db.collection("movie_suggestions").insertOne(suggestion);
      rabbitChannel.ack(delivery);
      console.log(`Processed suggestion ${message.suggestion_id}: ${status}`);
    } catch (error) {
      rabbitChannel.nack(delivery, false, false);
      console.error("Suggestion processing failed", error.message);
    }
  }, { noAck: false });

  console.log(`Worker consuming ${queueName}`);
}

process.on("SIGTERM", async () => {
  if (rabbitChannel) await rabbitChannel.close().catch(() => { });
  if (rabbitConnection) await rabbitConnection.close().catch(() => { });
  if (mongoClient) await mongoClient.close().catch(() => { });
  process.exit(0);
});

main().catch(async (error) => {
  console.error("Fatal worker error", error);
  await wait(30000);
  process.exit(1);
});
