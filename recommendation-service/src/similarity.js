function normalizeGenre(genre) {
  return typeof genre === "string" ? genre.trim().toLowerCase() : "";
}

function getSimilarMovies(movieId, movieById, genreMovies, popularMovies, limit = 10) {
  const source = movieById.get(movieId);
  if (!source) return [];

  const candidateIds = new Set(popularMovies.slice(0, 100));
  for (const genre of source.genres) {
    for (const candidateId of genreMovies.get(genre) || []) {
      candidateIds.add(candidateId);
    }
  }
  candidateIds.delete(movieId);

  const sourceGenres = new Set(source.genres.map(normalizeGenre).filter(Boolean));
  return [...candidateIds]
    .map((candidateId) => {
      const movie = movieById.get(candidateId);
      if (!movie) return null;

      const candidateGenres = new Set(movie.genres.map(normalizeGenre).filter(Boolean));
      const sharedGenres = [...sourceGenres].filter((genre) => candidateGenres.has(genre));
      const genreUnionSize = new Set([...sourceGenres, ...candidateGenres]).size;
      const genreSimilarity = genreUnionSize ? sharedGenres.length / genreUnionSize : 0;
      const sourceYear = Number(source.year);
      const candidateYear = Number(movie.year);
      const yearsPresent = source.year !== null && source.year !== undefined && source.year !== ""
        && movie.year !== null && movie.year !== undefined && movie.year !== "";
      const yearSimilarity = yearsPresent && Number.isFinite(sourceYear) && Number.isFinite(candidateYear)
        ? Math.max(0, 1 - Math.abs(sourceYear - candidateYear) / 50)
        : 0;
      const ratingSimilarity = Number.isFinite(source.imdbRating) && Number.isFinite(movie.imdbRating)
        ? Math.max(0, 1 - Math.abs(source.imdbRating - movie.imdbRating) / 10)
        : 0;
      const score = (genreSimilarity * 0.8) + (yearSimilarity * 0.15) + (ratingSimilarity * 0.05);
      const reason = sharedGenres.length
        ? `Coincide en géneros: ${sharedGenres.slice(0, 2).join(", ")}`
        : "Coincide en época y valoración";

      return {
        movie,
        score: Number(score.toFixed(4)),
        reason
      };
    })
    .filter(Boolean)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);
}

module.exports = { getSimilarMovies };
