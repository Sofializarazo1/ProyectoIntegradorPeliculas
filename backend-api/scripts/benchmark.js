const { performance } = require("node:perf_hooks");

const baseUrl = process.env.BENCHMARK_GATEWAY_URL || "http://127.0.0.1:3000";
const userId = process.env.BENCHMARK_USER || "usr_0001";
const sampleCount = 200;

function percentile(values, percentileValue) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(Math.ceil(percentileValue * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(index, 0)];
}

async function benchmarkEndpoint(endpoint, validatePayload, label) {
  const timings = [];
  let serverTiming = "";
  for (let index = 0; index < sampleCount; index += 1) {
    const startedAt = performance.now();
    const response = await fetch(endpoint);
    const payload = await response.json().catch(() => ({}));
    timings.push(performance.now() - startedAt);
    serverTiming = response.headers.get("server-timing") || "";
    if (!response.ok || !validatePayload(payload)) {
      throw new Error(`Gateway returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
    }
  }
  const result = {
    endpoint,
    label,
    samples: sampleCount,
    p50_ms: Number(percentile(timings, 0.5).toFixed(2)),
    p95_ms: Number(percentile(timings, 0.95).toFixed(2)),
    p99_ms: Number(percentile(timings, 0.99).toFixed(2)),
    max_ms: Number(Math.max(...timings).toFixed(2)),
    last_server_timing: serverTiming
  };
  console.log(JSON.stringify(result));
  if (result.max_ms >= 100) {
    throw new Error(`Gateway maximum latency reached ${result.max_ms}ms (target: <100ms)`);
  }
}

async function main() {
  const movieResponse = await fetch(`${baseUrl}/movies?limit=1`);
  const moviePayload = await movieResponse.json().catch(() => ({}));
  if (!movieResponse.ok || !moviePayload.items?.[0]?._id) {
    throw new Error(`Could not select a movie for the similar-movies benchmark (HTTP ${movieResponse.status})`);
  }
  const movieId = moviePayload.items[0]._id;
  await benchmarkEndpoint(
    `${baseUrl}/recommendations/${encodeURIComponent(userId)}`,
    (payload) => Array.isArray(payload.items),
    "recommendations"
  );
  await benchmarkEndpoint(
    `${baseUrl}/movies/${encodeURIComponent(movieId)}/similar?limit=8`,
    (payload) => Array.isArray(payload.items) && payload.items.length <= 8,
    "similar movies"
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
