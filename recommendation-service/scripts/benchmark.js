const { performance } = require("node:perf_hooks");

const baseUrl = process.argv[2] || "http://localhost:3100";
const sampleCount = 200;

function percentile(values, percentileValue) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(Math.ceil(percentileValue * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(index, 0)];
}

async function benchmarkUser(userId, expectedStrategy, mode = "") {
  const timings = [];
  let actualStrategy;
  for (let index = 0; index < sampleCount; index += 1) {
    const startedAt = performance.now();
    const response = await fetch(`${baseUrl}/recommendations/${userId}${mode}`);
    const elapsed = performance.now() - startedAt;
    if (!response.ok) throw new Error(`${userId} returned HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.items) || payload.items.length > 10) {
      throw new Error(`${userId} returned an invalid recommendation list`);
    }
    if (index === 0) actualStrategy = payload.strategy;
    timings.push(elapsed);
  }
  const result = {
    user_id: userId,
    test_case: expectedStrategy === "popular-fallback" ? "simulated user with no history" : "user with review history",
    expected_strategy: expectedStrategy,
    actual_strategy: actualStrategy,
    p50_ms: Number(percentile(timings, 0.5).toFixed(2)),
    p95_ms: Number(percentile(timings, 0.95).toFixed(2)),
    p99_ms: Number(percentile(timings, 0.99).toFixed(2)),
    max_ms: Number(Math.max(...timings).toFixed(2))
  };
  console.log(JSON.stringify(result));
  if (actualStrategy !== expectedStrategy) {
    throw new Error(`${userId} did not exercise the expected recommendation strategy`);
  }
  if (result.p95_ms >= 50) throw new Error(`${userId} exceeded the 50ms p95 target`);
  if (result.p99_ms >= 100) throw new Error(`${userId} exceeded the 100ms p99 limit`);
  if (result.max_ms >= 100) throw new Error(`${userId} exceeded the 100ms maximum latency limit`);
}

async function main() {
  const healthResponse = await fetch(`${baseUrl}/health`);
  if (!healthResponse.ok) throw new Error("Recommendation service is not ready");
  const health = await healthResponse.json();
  const personalizedUser = process.env.BENCHMARK_PERSONALIZED_USER || health.index?.benchmark_users?.personalized;
  const coldStartUser = process.env.BENCHMARK_COLD_USER || health.index?.benchmark_users?.personalized;
  if (!personalizedUser || !coldStartUser) throw new Error("Could not find a valid user for benchmark");
  console.log(JSON.stringify({ sample_count: sampleCount, index: health.index }));
  await benchmarkUser(personalizedUser, "hybrid-personalized");
  await benchmarkUser(coldStartUser, "popular-fallback", "?mode=popular");
  console.log("Benchmark passed: 200 requests per strategy stayed below 100ms.");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
