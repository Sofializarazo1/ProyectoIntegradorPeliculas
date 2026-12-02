"use strict";

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function movieIdString(value) {
  if (typeof value === "string") return value.toLowerCase();
  if (value && typeof value.toHexString === "function") return value.toHexString().toLowerCase();
  return null;
}

function addToGroup(groups, key, rating) {
  if (!key) return;
  const values = groups.get(key) || [];
  values.push(rating);
  groups.set(key, values);
}

function summarizeGroups(groups) {
  return new Map([...groups.entries()].map(([key, values]) => {
    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + ((value - average) ** 2), 0) / values.length;
    return [key, {
      count: values.length,
      median: median(values),
      standardDeviation: Math.sqrt(variance)
    }];
  }));
}

function buildRatingStatistics(reviews) {
  const userGroups = new Map();
  const movieGroups = new Map();
  for (const review of reviews) {
    if (typeof review.rating !== "number" || !Number.isFinite(review.rating) ||
        review.rating < 1 || review.rating > 5) continue;
    addToGroup(userGroups, review.user_id, review.rating);
    addToGroup(movieGroups, movieIdString(review.movie_id), review.rating);
  }
  return {
    byUser: summarizeGroups(userGroups),
    byMovie: summarizeGroups(movieGroups)
  };
}

function imputeStatistically(review, statistics, { minimumHistory = 3, maximumStandardDeviation = 1 } = {}) {
  const user = statistics.byUser.get(review.user_id);
  const movie = statistics.byMovie.get(movieIdString(review.movie_id));
  const confident = [user, movie].filter((summary) =>
    summary &&
    summary.count >= minimumHistory &&
    summary.standardDeviation <= maximumStandardDeviation
  );
  if (confident.length === 0) return null;

  if (confident.length === 2 && Math.abs(confident[0].median - confident[1].median) > 1) {
    return null;
  }

  const rating = Number((
    confident.reduce((sum, summary) => sum + summary.median, 0) / confident.length
  ).toFixed(1));
  const sources = [];
  if (confident.includes(user)) sources.push(`user history median ${user.median} from ${user.count} ratings`);
  if (confident.includes(movie)) sources.push(`item history median ${movie.median} from ${movie.count} ratings`);
  const confidence = confident.length === 2 && confident.every((summary) => summary.standardDeviation <= 0.5)
    ? "high"
    : "medium";

  return {
    rating,
    confidence,
    justification: `Historical statistics: ${sources.join("; ")}.`,
    provider: "historical-statistics",
    method: "statistical",
    model: null
  };
}

module.exports = { buildRatingStatistics, imputeStatistically, median };
