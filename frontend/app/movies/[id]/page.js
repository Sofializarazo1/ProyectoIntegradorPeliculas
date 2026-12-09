"use client";

import { use, useCallback, useEffect, useState } from "react";
import MoviePoster from "../../../components/MoviePoster";

function formatReviewRating(rating) {
  if (typeof rating !== "number" || !Number.isFinite(rating) || rating < 1 || rating > 5) {
    return "Sin puntuación";
  }
  const fullStars = Math.floor(rating);
  const halfStar = rating - fullStars >= 0.5 ? "½" : "";
  const emptyStars = 5 - Math.ceil(rating);
  const numericRating = Number.isInteger(rating) ? rating.toString() : rating.toFixed(1);
  return `${"★".repeat(fullStars)}${halfStar}${"☆".repeat(emptyStars)} ${numericRating}/5`;
}

export default function MovieDetailPage({ params }) {
  const { id } = use(params);
  const [data, setData] = useState(null);
  const [status, setStatus] = useState(null);
  const [similarMovies, setSimilarMovies] = useState([]);
  const [similarLoading, setSimilarLoading] = useState(false);
  const [similarError, setSimilarError] = useState("");
  const [userId, setUserId] = useState("usr_0001");
  const [hasSpoilers, setHasSpoilers] = useState(false);
  const [votedReviews, setVotedReviews] = useState({});
  const [isInWatchlist, setIsInWatchlist] = useState(false); // <-- AGREGÁ ESTO ACÁ


  const [translatedReviews, setTranslatedReviews] = useState({});
  const [translatingReviews, setTranslatingReviews] = useState({});

  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const unlocked = Boolean(status?.data_cleaned && status?.recommender_ready);

  const loadMovie = useCallback(async () => {
    const response = await fetch(`/api/movies/${id}`, { cache: "no-store" });
    if (!response.ok) throw new Error("No se pudo cargar la película.");
    setData(await response.json());
  }, [id]);

  const loadStatus = useCallback(async () => {
    const response = await fetch("/api/status", { cache: "no-store" });
    if (response.ok) setStatus(await response.json());
  }, []);

  useEffect(() => {
    loadMovie().catch((loadError) => setError(loadError.message));
    loadStatus();
    const poll = window.setInterval(() => {
      loadStatus();
      loadMovie().catch((loadError) => setError(loadError.message));
    }, 2500);
    const savedUser = window.localStorage.getItem("dcic-user-id");
    if (savedUser && /^usr_(\d{4})$/.test(savedUser)) setUserId(savedUser);
    return () => window.clearInterval(poll);
  }, [loadMovie, loadStatus]);

  useEffect(() => {
    if (!unlocked) {
      setSimilarMovies([]);
      setSimilarLoading(false);
      return;
    }
    let active = true;
    setSimilarLoading(true);
    setSimilarError("");
    fetch(`/api/movies/${id}/similar?limit=8`, { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || "No se pudieron cargar películas similares.");
        return payload;
      })
      .then((payload) => active && setSimilarMovies(payload.items || []))
      .catch((loadError) => active && setSimilarError(loadError.message))
      .finally(() => active && setSimilarLoading(false));
    return () => { active = false; };
  }, [id, unlocked]);

  useEffect(() => {
    if (!id || !userId) return;
    fetch(`/api/watchlist/${userId}`)
      .then(r => r.json())
      .then(data => {
        const found = data.items?.some(item => item.movie_id === id);
        setIsInWatchlist(!!found);
      })
      .catch(console.error);
  }, [id, userId]);

  async function handleVote(reviewId) {
    // Si ya votó, no hacemos nada (o podríamos dejar desvotar, pero lo haremos simple)
    if (votedReviews[reviewId]) return;

    try {
      const response = await fetch(`/api/reviews/${reviewId}/vote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: userId })
      });
      const payload = await response.json();

      if (response.ok) {
        setVotedReviews(prev => ({ ...prev, [reviewId]: true }));
        // Refrescamos la película para actualizar el contador de votos
        loadMovie().catch((err) => console.error(err));
      }
    } catch (error) {
      console.error("Error al votar", error);
    }
  }

  async function toggleWatchlist() {
    try {
      const res = await fetch(`/api/watchlist/${userId}/${id}`, { method: "POST" });
      const data = await res.json();
      setIsInWatchlist(data.added);
    } catch (err) {
      alert("Error al modificar la watchlist");
    }
  }



  async function submitInteraction(event) {
    event.preventDefault();
    setError("");
    setMessage("");
    setSubmitting(true);
    try {
      const response = await fetch("/api/interactions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: userId, movie_id: id, ...(rating ? { rating } : {}), ...(comment.trim() ? { comment: comment.trim() } : {}), has_spoilers: hasSpoilers })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "No se pudo enviar la reseña.");
      setMessage("¡Recibido! Tu reseña está en proceso y aparecerá al guardarse.");
      setRating(0);
      setHasSpoilers(false);
      setComment("");
      window.setTimeout(() => loadMovie().catch((loadError) => setError(loadError.message)), 1000);
    } catch (submitError) {
      setError(submitError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTranslateReview(reviewId, originalText) {
    // Si ya está traducida, volvemos al original
    if (translatedReviews[reviewId]) {
      setTranslatedReviews(prev => ({ ...prev, [reviewId]: null }));
      return;
    }

    setTranslatingReviews(prev => ({ ...prev, [reviewId]: true }));

    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: originalText, target_language: "español" })
      });
      const payload = await response.json();

      if (!response.ok) throw new Error(payload.error || "Error al traducir");

      setTranslatedReviews(prev => ({ ...prev, [reviewId]: payload.translated }));
    } catch (error) {
      alert("No se pudo traducir: " + error.message);
    } finally {
      setTranslatingReviews(prev => ({ ...prev, [reviewId]: false }));
    }
  }

  if (!data) return <main className="detail-page content-wrap"><p className="eyebrow"><a href="/">← VOLVER AL CATÁLOGO</a></p>{error ? <div className="empty-catalog">{error}</div> : <div className="loading-panel">Cargando película…</div>}</main>;
  const { movie, reviews } = data;
  return (
    <main className="detail-page content-wrap">
      <a className="back-link" href="/">← Volver al catálogo</a>
      {status && !unlocked && <div className={`curation-banner compact-banner${status.cleaning_status === "failed" ? " curation-banner--failed" : ""}`} role={status.cleaning_status === "failed" ? "alert" : "status"}>
        {status.cleaning_status === "failed" ? <span className="curation-failure-icon" aria-hidden="true">!</span> : <span className="spinner" />}
        <div><strong>{status.cleaning_status === "failed" ? "La preparación de datos se detuvo" : status.data_cleaned ? "Preparando recomendaciones" : "Curación de datos en proceso"}</strong><p>{status.cleaning_status === "failed" ? "Podés explorar el catálogo, pero los votos y las recomendaciones siguen deshabilitados hasta que se recupere el proceso." : "Podés explorar; las interacciones se habilitarán al finalizar la preparación."}</p></div>
      </div>}
      <section className="detail-hero">
        <MoviePoster src={movie.poster} title={movie.title} className="detail-poster" sizes="(max-width: 768px) 42vw, 260px" priority />
        <div className="detail-copy">
          <p className="eyebrow">{Array.isArray(movie.genres) ? movie.genres.join(" · ").toUpperCase() : "DCIC FLIX"}</p>
          <h1>{movie.title}</h1>
          <button 
            onClick={toggleWatchlist} 
            style={{ padding: "8px 16px", marginTop: "12px", borderRadius: "6px", cursor: "pointer", background: isInWatchlist ? "#333" : "transparent", color: "#fff", border: "1px solid #fff" }}
          >
            {isInWatchlist ? "✓ En tu lista (Por ver)" : "+ Agregar a Por ver"}
          </button>
          <p className="detail-facts">{movie.year || "Año desconocido"}{movie.runtime ? ` · ${movie.runtime} min` : ""}{movie.rated ? ` · ${movie.rated}` : ""}</p>
          {movie.plot && <p className="detail-plot">{movie.plot}</p>}
          {movie.directors?.length > 0 && <p className="detail-director"><span>DIRECCIÓN</span>{movie.directors.join(", ")}</p>}
          {Array.isArray(movie.cast) && movie.cast.some((name) => typeof name === "string" && name.trim()) && <p className="detail-cast"><span>REPARTO</span>{movie.cast.filter((name) => typeof name === "string" && name.trim()).slice(0, 8).join(", ")}</p>}
          {movie.imdb?.rating && <p className="detail-rating">★ <strong>{movie.imdb.rating}</strong><span>IMDb</span></p>}
        </div>
      </section>
      <section className="similar-section" aria-labelledby="similar-heading">
        <div className="section-heading review-heading">
          <div><p className="eyebrow">PARA SEGUIR EXPLORANDO</p><h2 id="similar-heading">Películas similares<span className="accent-dot">.</span></h2></div>
        </div>
        {!unlocked ? <div className="recommendation-locked"><span className="lock-icon" aria-hidden="true">⌑</span><div><strong>Similitudes en preparación</strong><p>Esta selección estará disponible cuando la curación y el índice estén listos.</p></div></div>
          : similarLoading ? <div className="loading-panel">Buscando películas similares…</div>
            : similarError ? <p className="error-message" role="alert">{similarError}</p>
              : similarMovies.length ? <div className="similar-grid">
                {similarMovies.map(({ movie: similarMovie, reason }) => <a className="similar-card" href={`/movies/${similarMovie.id}`} key={similarMovie.id}>
                  <MoviePoster src={similarMovie.poster} title={similarMovie.title} className="similar-card__poster" sizes="(max-width: 768px) 42vw, 180px" />
                  <span className="similar-card__title">{similarMovie.title}</span>
                  {similarMovie.year && <span className="similar-card__year">{similarMovie.year}</span>}
                  <span className="similar-card__reason">{reason}</span>
                </a>)}
              </div> : <p className="empty-note">No encontramos coincidencias para esta película.</p>}
      </section>
      <section className="review-layout" aria-label="Reseñas y formulario de valoración">
        <div>
          <div className="section-heading review-heading"><div><p className="eyebrow">LO QUE DICE LA GENTE</p><h2>Reseñas<span className="accent-dot">.</span></h2></div><span className="review-count">{reviews?.length || 0} recientes</span></div>
          <div className="review-list">
            {reviews?.length ? reviews.map((review) => {
              const isTranslated = !!translatedReviews[review._id];
              const currentText = isTranslated ? translatedReviews[review._id] : review.comment;

              return (
                <article className="review-card" key={review._id}>
                  <div className="review-card-top">
                    <strong>{review.user_name || review.user_id || "Espectador"}</strong>
                    <span>{formatReviewRating(review.rating)}</span>
                  </div>
                  {review.has_spoilers ? (
                    <div>
                      <p style={{ filter: "blur(5px)", userSelect: "none", cursor: "pointer" }} title="Hacé clic para revelar">
                        {currentText || "Dejó una puntuación sin comentario."}
                      </p>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.target.previousElementSibling.style.filter = "none";
                          e.target.style.display = "none";
                        }}
                        style={{ fontSize: "12px", background: "transparent", border: "1px solid #555", color: "#ccc", padding: "4px 8px", borderRadius: "4px", cursor: "pointer", marginBottom: "8px" }}
                      >
                        ⚠️ Mostrar spoiler
                      </button>
                    </div>
                  ) : (
                    <p>{currentText || "Dejó una puntuación sin comentario."}</p>
                  )}

                  {review.comment && (
                    <button
                      type="button"
                      onClick={() => handleTranslateReview(review._id, review.comment)}
                      disabled={translatingReviews[review._id]}
                      className="translate-btn"
                    >
                      {translatingReviews[review._id] ? "Traduciendo..." : isTranslated ? "Ver original en inglés" : "🌐 Traducir al español"}
                    </button>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
                    <button
                      type="button"
                      onClick={() => handleVote(review._id)}
                      disabled={votedReviews[review._id]}
                      style={{
                        fontSize: "12px",
                        background: votedReviews[review._id] ? "#4CAF50" : "transparent",
                        border: "1px solid #555",
                        color: votedReviews[review._id] ? "#fff" : "#ccc",
                        padding: "4px 8px",
                        borderRadius: "4px",
                        cursor: votedReviews[review._id] ? "default" : "pointer"
                      }}
                    >
                      👍 Útil ({review.votes_count || 0})
                    </button>
                  </div>


                  <time>{review.date ? new Date(review.date).toLocaleDateString("es-AR") : ""}</time>
                </article>
              );
            }) : <div className="empty-note">Todavía no hay reseñas para esta película.</div>}
          </div>
        </div>
        <aside className="review-form-wrap">
          <form className="review-form" onSubmit={submitInteraction}>
            <p className="eyebrow">TU OPINIÓN</p><h3>Deja tu reseña</h3>
            <label className="form-label">Perfil
              <span className="detail-user-picker"><span>usr_</span><input aria-label="Número de usuario" inputMode="numeric" maxLength={4} value={userId.slice(4)} onChange={(event) => {
                const number = Math.min(Math.max(Number(event.target.value) || 1, 1), 2000);
                const nextUser = `usr_${String(number).padStart(4, "0")}`;
                setUserId(nextUser);
                window.localStorage.setItem("dcic-user-id", nextUser);
              }} /></span>
            </label>
            <fieldset className="rating-picker" disabled={!unlocked}>
              <legend>Tu puntuación</legend>
              <div>{[1, 2, 3, 4, 5].map((value) => <button type="button" className={value <= rating ? "selected" : ""} key={value} onClick={() => setRating(value)} aria-label={`${value} estrellas`}>★</button>)}</div>
            </fieldset>
            <label className="form-label">Comentario
              <textarea value={comment} onChange={(event) => setComment(event.target.value)} maxLength={1000} rows={4} placeholder="¿Qué te pareció la película?" disabled={!unlocked} />
            </label>

            {/* 👇 EL CHECKBOX VA AQUÍ 👇 */}
            <label className="form-label" style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", marginBottom: "16px" }}>
              <input
                type="checkbox"
                checked={hasSpoilers}
                onChange={(event) => setHasSpoilers(event.target.checked)}
                style={{ width: "16px", height: "16px", cursor: "pointer" }}
              />
              <span>Esta reseña contiene spoilers</span>
            </label>
            {/* 👆 FIN DEL CHECKBOX 👆 */}
            {!unlocked && <p className="form-hint">Disponible cuando termine la curación de datos.</p>}
            {message && <p className="success-message" role="status">{message}</p>}
            {error && <p className="error-message" role="alert">{error}</p>}
            <button className="primary-button form-submit" type="submit" disabled={!unlocked || submitting || (!rating && !comment.trim())}>{submitting ? "Enviando…" : "Enviar reseña"} <span>→</span></button>
          </form>
        </aside>
      </section>
    </main>
  );
}
