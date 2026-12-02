"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { parseBatchRatings, splitIntoBatches } = require("../src/rating-batch");

test("splits 2,130 reviews into fifteen batches of at most 150", () => {
  const batches = splitIntoBatches(Array.from({ length: 2130 }, (_, index) => index), 150);
  assert.equal(batches.length, 15);
  assert.deepEqual(batches.map((batch) => batch.length), [
    ...Array(14).fill(150),
    30
  ]);
});

test("validates and orders LLM results by their input index", () => {
  const results = parseBatchRatings(JSON.stringify({
    ratings: [
      { index: 1, rating: 5, justification: "Positive." },
      { index: 0, rating: 2, justification: "Mostly negative." }
    ]
  }), 2);

  assert.deepEqual(results, [
    { rating: 2, justification: "Mostly negative." },
    { rating: 5, justification: "Positive." }
  ]);
});

test("rejects incomplete or duplicate LLM batch output", () => {
  assert.throws(() => parseBatchRatings(JSON.stringify({
    ratings: [{ index: 0, rating: 3, justification: "Neutral." }]
  }), 2), /expected 2/);

  assert.throws(() => parseBatchRatings(JSON.stringify({
    ratings: [
      { index: 0, rating: 3, justification: "Neutral." },
      { index: 0, rating: 4, justification: "Positive." }
    ]
  }), 2), /duplicate review index/);
});
