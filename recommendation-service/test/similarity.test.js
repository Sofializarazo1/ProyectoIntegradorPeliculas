const assert = require("node:assert/strict");
const test = require("node:test");
const { getSimilarMovies } = require("../src/similarity");

test("ranks candidates by shared genres and metadata and excludes the source movie", () => {
  const movies = new Map([
    ["source", { id: "source", genres: ["Drama", "Thriller"], year: 2010, imdbRating: 8 }],
    ["close", { id: "close", genres: ["Drama", "Thriller"], year: 2011, imdbRating: 7.8 }],
    ["partial", { id: "partial", genres: ["Drama"], year: 2010, imdbRating: 8 }],
    ["different", { id: "different", genres: ["Action"], year: 2011, imdbRating: 8 }]
  ]);
  const genreMovies = new Map([
    ["Drama", ["source", "close", "partial"]],
    ["Thriller", ["source", "close"]],
    ["Action", ["different"]]
  ]);

  const results = getSimilarMovies("source", movies, genreMovies, ["different"], 3);

  assert.deepEqual(results.map((result) => result.movie.id), ["close", "partial", "different"]);
  assert.equal(results[0].reason, "Coincide en géneros: drama, thriller");
  assert.ok(results.every((result) => result.movie.id !== "source"));
});

test("returns no results for an unknown movie and honors the requested limit", () => {
  const movies = new Map([
    ["source", { id: "source", genres: ["Drama"], year: 2010, imdbRating: 8 }],
    ["one", { id: "one", genres: ["Drama"], year: 2011, imdbRating: 8 }],
    ["two", { id: "two", genres: ["Drama"], year: 2012, imdbRating: 7 }]
  ]);
  const genreMovies = new Map([["Drama", ["source", "one", "two"]]]);

  assert.deepEqual(getSimilarMovies("missing", movies, genreMovies, []), []);
  assert.equal(getSimilarMovies("source", movies, genreMovies, [], 1).length, 1);
});

test("does not treat missing years as matching metadata", () => {
  const movies = new Map([
    ["source", { id: "source", genres: [], year: null, imdbRating: null }],
    ["candidate", { id: "candidate", genres: [], year: null, imdbRating: null }]
  ]);

  assert.equal(getSimilarMovies("source", movies, new Map(), ["candidate"])[0].score, 0);
});
