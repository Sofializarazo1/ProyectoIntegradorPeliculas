"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import MoviePoster from "../components/MoviePoster";

const GENRE_TABS = ["Destacadas", "Mejor valoradas", "Recientes", "Premiadas"];

function movieRating(movie) {
  return Number(movie.imdb?.rating ?? movie.imdbRating) || 0;
}

function movieId(movie) {
  return movie._id || movie.id;
}

function hasAwards(movie) {
  const awards = movie.awards;
  return Boolean(awards && ((Number(awards.wins) || 0) > 0 || (Number(awards.nominations) || 0) > 0));
}

function MovieCard({ movie, featured = false }) {
  const genres = Array.isArray(movie.genres) ? movie.genres.slice(0, 2).join(" · ") : "";
  const rating = movieRating(movie);

  return (
    <a className={`movie-card${featured ? " movie-card--featured" : ""}`} href={`/movies/${movieId(movie)}`} aria-label={`Ver ${movie.title}`}>
      <div className="movie-card__art">
        <MoviePoster src={movie.poster} title={movie.title} />
        <span className="movie-card__year">{movie.year || "DCIC / 26"}</span>
        <span className="movie-card__open" aria-hidden="true">↗</span>
        <div className="movie-card__caption">
          <span>{genres || "CINE PARA DESCUBRIR"}</span>
          <h3>{movie.title}</h3>
          <p>{rating ? <><span className="rating-star">★</span> {rating}</> : "Una nueva historia"}</p>
        </div>
      </div>
      <div className="movie-card__meta"><span>{movie.runtime ? `${movie.runtime} MIN` : "LARGOMETRAJE"}</span><span>{movie.year || "DCIC / 26"}</span></div>
    </a>
  );
}

function GenreRow({ genre, movies, index, onExplore }) {
  const [activeTab, setActiveTab] = useState(GENRE_TABS[0]);
  const sortedMovies = useMemo(() => {
    const inGenre = movies.filter((movie) => Array.isArray(movie.genres) && movie.genres.includes(genre));
    if (activeTab === "Mejor valoradas") return [...inGenre].sort((a, b) => movieRating(b) - movieRating(a));
    if (activeTab === "Recientes") return [...inGenre].sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
    if (activeTab === "Premiadas") return inGenre.filter(hasAwards).sort((a, b) => (Number(b.awards?.wins) || 0) - (Number(a.awards?.wins) || 0));
    return inGenre;
  }, [activeTab, genre, movies]);

  return (
    <section className={`genre-row${index % 2 ? " genre-row--alt" : ""}`} aria-labelledby={`genre-${index}`}>
      <div className="genre-row__heading">
        <div>
          <p className="eyebrow">COLECCIÓN / {String(index + 1).padStart(2, "0")}</p>
          <h3 id={`genre-${index}`}>{genre}</h3>
          <a className="text-link" href="#catalog" onClick={() => onExplore(genre)}>Explorar {genre}<span aria-hidden="true"> ↗</span></a>
        </div>
        <div className="genre-row__tabs" role="tablist" aria-label={`Ordenar películas de ${genre}`}>
          {GENRE_TABS.map((tab) => (
            <button type="button" role="tab" aria-selected={activeTab === tab} className={activeTab === tab ? "is-active" : ""} key={tab} onClick={() => setActiveTab(tab)}>{tab}</button>
          ))}
        </div>
      </div>
      {sortedMovies.length ? (
        <div className="genre-row__cards">{sortedMovies.slice(0, 4).map((movie) => <MovieCard key={movie._id} movie={movie} />)}</div>
      ) : (
        <p className="empty-note">{activeTab === "Premiadas" ? "No hay premios registrados para esta selección." : "No hay películas disponibles para este género."}</p>
      )}
    </section>
  );
}

function ReviewCard({ review }) {
  const stars = Math.min(Math.max(Number(review.rating) || 0, 0), 5);
  return (
    <article className="community-review">
      <div className="community-review__rating" aria-label={`${stars} de 5 estrellas`}>
        <span className="laurel" aria-hidden="true">❧</span>
        <span>{"★".repeat(stars)}{"☆".repeat(5 - stars)}</span>
        <span className="laurel laurel--reverse" aria-hidden="true">❧</span>
      </div>
      <blockquote>{review.comment || "Una historia que merece volver a verse."}</blockquote>
      <p>{review.user_name || review.user_id || "ESPECTADOR"} <span>·</span> RESEÑA DE LA COMUNIDAD</p>
    </article>
  );
}

export default function HomePage() {
  const [status, setStatus] = useState(null);
  const [movies, setMovies] = useState([]);
  const [recommendations, setRecommendations] = useState([]);
  const [featuredDetail, setFeaturedDetail] = useState(null);
  const [userId, setUserId] = useState("usr_0001");
  const [inputValue, setInputValue] = useState("0001");
  const [search, setSearch] = useState("");
  const [genre, setGenre] = useState("");
  const [year, setYear] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(true);
  const carouselRef = useRef(null);
  const ready = Boolean(status?.data_cleaned && status?.recommender_ready);
  const featuredMovie = featuredDetail?.movie || movies[0] || null;
  const featuredReview = featuredDetail?.reviews?.find((review) => review.comment?.trim()) || null;
  const rowGenres = useMemo(() => [...new Set(movies.flatMap((movie) => Array.isArray(movie.genres) ? movie.genres : []))].slice(0, 3), [movies]);

  const loadStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/status", { cache: "no-store" });
      if (!response.ok) throw new Error("No se pudo consultar el estado del sistema.");
      setStatus(await response.json());
    } catch (loadError) {
      setError(loadError.message);
    }
  }, []);

  useEffect(() => {
    loadStatus();
    const timer = window.setInterval(loadStatus, 2500);
    const savedUser = window.localStorage.getItem("dcic-user-id");
    if (savedUser && /^usr_(\d{4})$/.test(savedUser)) {
      setUserId(savedUser);
      setInputValue(savedUser.slice(4));
    }
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  useEffect(() => {
    const query = new URLSearchParams({ page: String(page), limit: "20" });
    if (search.trim()) query.set("search", search.trim());
    if (genre) query.set("genre", genre);
    if (year) query.set("year", year);
    let active = true;
    setCatalogLoading(true);
    fetch(`/api/movies?${query}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("No se pudo cargar el catálogo.");
        return response.json();
      })
      .then((payload) => {
        if (!active) return;
        setMovies(payload.items || []);
        setTotal(payload.total || 0);
      })
      .catch((loadError) => active && setError(loadError.message))
      .finally(() => active && setCatalogLoading(false));
    return () => { active = false; };
  }, [page, search, genre, year]);

  const featuredId = movies[0]?._id;
  useEffect(() => {
    if (!featuredId) {
      setFeaturedDetail(null);
      return;
    }
    let active = true;
    setFeaturedDetail(null);
    fetch(`/api/movies/${featuredId}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("No se pudo cargar la película destacada.");
        return response.json();
      })
      .then((payload) => active && setFeaturedDetail(payload))
      .catch((loadError) => active && setError(loadError.message));
    return () => { active = false; };
  }, [featuredId]);

  useEffect(() => {
    if (!ready) {
      setRecommendations([]);
      return;
    }
    let active = true;
    fetch(`/api/recommendations/${userId}`, { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || "No se pudieron cargar las recomendaciones.");
        return payload;
      })
      .then((payload) => active && setRecommendations(payload.items || []))
      .catch((loadError) => active && setError(loadError.message));
    return () => { active = false; };
  }, [ready, userId]);

  function selectUser(value) {
    const normalized = `usr_${String(Math.min(Math.max(Number(value) || 1, 1), 2000)).padStart(4, "0")}`;
    setUserId(normalized);
    window.localStorage.setItem("dcic-user-id", normalized);
  }

  function exploreGenre(value) {
    setGenre(value);
    setSearch("");
    setYear("");
    setPage(1);
  }

  function moveCarousel(direction) {
    carouselRef.current?.scrollBy({ left: direction * 310, behavior: "smooth" });
  }

  const plot = featuredMovie?.plot || featuredMovie?.fullplot;
  const featuredRating = featuredMovie ? movieRating(featuredMovie) : 0;

  return (
    <main className="home-page">
      {status && !ready && (
        <section className={`curation-banner${status.cleaning_status === "failed" ? " curation-banner--failed" : ""}`} id="system" role={status.cleaning_status === "failed" ? "alert" : "status"}>
          {status.cleaning_status === "failed" ? <span className="curation-failure-icon" aria-hidden="true">!</span> : <span className="spinner" aria-hidden="true" />}
          <div className="curation-banner__copy">
            <strong>{status.cleaning_status === "failed" ? "La preparación de datos se detuvo" : status.data_cleaned ? "Preparando recomendaciones" : "Curación de datos en proceso"}</strong>
            <p>{status.cleaning_status === "failed" ? "El catálogo sigue disponible, pero los votos y las recomendaciones permanecerán deshabilitados hasta que se recupere el proceso." : "El catálogo está disponible. Votos y recomendaciones se habilitarán cuando termine la preparación."}</p>
            {status.cleaning_status !== "failed" && <span className="curation-progress"><span /></span>}
          </div>
          <span className="curation-state">{status.cleaning_status === "failed" ? "FALLÓ" : status.data_cleaned ? "INDEXANDO" : (status.cleaning_status || "PENDIENTE")}</span>
        </section>
      )}
      {error && <div className="notice-error" role="alert">{error}<button onClick={() => setError("")} aria-label="Cerrar aviso">×</button></div>}

      <section className="hero" aria-labelledby="hero-title">
        {featuredMovie?.poster && <MoviePoster src={featuredMovie.poster} title={featuredMovie.title} className="hero__backdrop" sizes="100vw" priority decorative />}
        <div className="hero__vignette" aria-hidden="true" />
        <div className="hero__grain" aria-hidden="true" />
        <div className="hero__inner">
          <div className="hero__copy">
            <p className="hero__eyebrow"><span className="status-pulse" /> DCIC · CINE &amp; CATÁLOGO <span className="hero__eyebrow-line" /></p>
            <p className="hero__overline">LA HISTORIA DESTACADA</p>
            <h1 id="hero-title">{featuredMovie?.title || "Tu próxima gran historia"}</h1>
            <p className="hero__facts">{featuredMovie?.year || "FLIX26"}{featuredMovie?.genres?.length ? ` · ${featuredMovie.genres.slice(0, 2).join(" · ")}` : ""}{featuredRating ? <> · <span className="rating-star">★</span> {featuredRating}</> : ""}</p>
            <p className="hero__summary">{plot || "Un catálogo creado para explorar, redescubrir favoritos y encontrar una historia para cada noche."}</p>
            <div className="hero__actions">
              <a className="button button--primary" href={featuredMovie?._id ? `/movies/${featuredMovie._id}` : "#catalog"}>Ver película <span aria-hidden="true">↗</span></a>
              <a className="button button--ghost" href="#catalog">Explorar catálogo <span aria-hidden="true">↓</span></a>
            </div>
            <div className="hero__metrics" aria-label="Datos del catálogo">
              <div><strong>{total.toLocaleString("es-AR")}</strong><span>PELÍCULAS</span></div>
              <i aria-hidden="true" />
              <div><strong>2.000</strong><span>PERFILES</span></div>
            </div>
          </div>
          {featuredReview && (
            <aside className="hero-quote">
              <div className="laurel-badge"><span aria-hidden="true">❧</span><strong>RESEÑA DESTACADA</strong><span className="laurel-badge__reverse" aria-hidden="true">❧</span></div>
              <blockquote>“{featuredReview.comment}”</blockquote>
              <p>{featuredReview.user_name || featuredReview.user_id || "ESPECTADOR"} <span>·</span> {featuredMovie?.title}</p>
            </aside>
          )}
        </div>
        <div className="hero__index"><span>01</span><span /> <span>UNA HISTORIA PARA CADA NOCHE</span></div>
      </section>

      {featuredMovie && (
        <section className="featured-synopsis section-shell" aria-labelledby="synopsis-title">
          <div className="featured-synopsis__heading">
            <p className="eyebrow">UNA HISTORIA, MUCHAS MIRADAS</p>
            <h2 id="synopsis-title">Hay películas<br />que no se <span className="crossed-word">terminan</span><br />cuando termina la función.</h2>
          </div>
          <div className="featured-synopsis__copy">
            <p className="eyebrow">EN FOCO · {featuredMovie.title}</p>
            <p>{plot || "Cada película abre una puerta a otra época, una emoción o una forma distinta de mirar. Encuentra tu próxima historia en el catálogo."}</p>
            <a className="text-link" href={`/movies/${featuredMovie._id}`}>Descubrir la película <span aria-hidden="true">↗</span></a>
          </div>
        </section>
      )}

      <section className="recommendation-section section-shell" id="recommendations">
        <div className="section-heading">
          <div><p className="eyebrow">SELECCIÓN PERSONAL</p><h2>Hechas para <span className="accent-text">ti.</span></h2></div>
          <div style={{ display: "flex", alignItems: "center" }}>
            <label className="user-picker" id="profile" style={{ margin: 0 }}>
              <span>PERFIL</span>
              <div className="user-picker__input" style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                <span>usr_</span>
                <input
                  aria-label="Número de usuario"
                  value={inputValue}
                  onChange={(event) => {
                    const raw = event.target.value.replace(/\D/g, "").slice(0, 4);
                    setInputValue(raw);
                  }}
                  onBlur={(event) => {
                    let raw = event.target.value.replace(/\D/g, "");
                    if (raw === "") raw = "1";
                    const number = Math.min(Math.max(Number(raw), 1), 2000);
                    selectUser(String(number));
                    setInputValue(String(number).padStart(4, "0"));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.target.blur();
                    }
                  }}
                  inputMode="numeric"
                  maxLength={4}
                  style={{ width: "60px", textAlign: "center" }}
                />

                <button
                  type="button"
                  onClick={() => {
                    const current = Number(inputValue) || 1;
                    const prev = Math.max(current - 1, 1);
                    selectUser(String(prev));
                    setInputValue(String(prev).padStart(4, "0"));
                  }}
                  style={{ cursor: "pointer", padding: "0 6px", border: "1px solid #ccc", borderRadius: "4px", background: "#fff" }}
                >
                  ◀
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const current = Number(inputValue) || 1;
                    const next = Math.min(current + 1, 2000);
                    selectUser(String(next));
                    setInputValue(String(next).padStart(4, "0"));
                  }}
                  style={{ cursor: "pointer", padding: "0 6px", border: "1px solid #ccc", borderRadius: "4px", background: "#fff" }}
                >
                  ▶
                </button>
              </div>
            </label>
            <a href="/perfil" style={{ marginLeft: "16px", background: "#4CAF50", color: "#fff", padding: "8px 16px", borderRadius: "6px", textDecoration: "none", fontSize: "14px", fontWeight: "bold", display: "inline-block" }}>
              Mi Perfil
            </a>
          </div>
        </div>
        {!ready ? (
          <div className="recommendation-locked"><span className="lock-icon" aria-hidden="true">⌑</span><div><strong>Tu selección se está preparando</strong><p>Las recomendaciones aparecen cuando la curación y el índice estén listos.</p></div></div>
        ) : recommendations.length ? (
          <div className="carousel-frame">
            <button className="carousel-arrow carousel-arrow--left" type="button" aria-label="Desplazar recomendaciones hacia la izquierda" onClick={() => moveCarousel(-1)}>←</button>
            <div className="movie-grid recommendation-grid" ref={carouselRef}>
              {recommendations.slice(0, 10).map((item, index) => <MovieCard key={item.movie.id} movie={{ ...item.movie, _id: item.movie.id }} featured={index === 2} />)}
            </div>
            <button className="carousel-arrow carousel-arrow--right" type="button" aria-label="Desplazar recomendaciones hacia la derecha" onClick={() => moveCarousel(1)}>→</button>
            <div className="carousel-dots" aria-hidden="true"><span className="is-active" /><span /><span /></div>
          </div>
        ) : <p className="empty-note">{ready ? "No hay recomendaciones disponibles para este perfil." : "Preparando recomendaciones para este perfil…"}</p>}
      </section>

      <section className="genre-section" id="genres" aria-label="Películas por género">
        <div className="section-shell genre-section__intro">
          <p className="eyebrow">RECORRIDOS CURADOS · FLIX26</p>
          <h2>El cine también<br /><span className="accent-text">se encuentra</span> por género.</h2>
        </div>
        {rowGenres.length ? rowGenres.map((value, index) => (
          <GenreRow key={value} genre={value} movies={movies} index={index} onExplore={exploreGenre} />
        )) : <p className="empty-note section-shell">{catalogLoading ? "Cargando colecciones…" : "No hay géneros para mostrar con esta selección."}</p>}
      </section>

      <section className="catalog-section section-shell" id="catalog">
        <div className="section-heading catalog-heading">
          <div><p className="eyebrow">EL ARCHIVO</p><h2>Explora el <span className="accent-text">catálogo.</span></h2><p className="section-subtitle">{total.toLocaleString("es-AR")} historias para descubrir</p></div>
          <div className="catalog-mark"><span>DCIC</span><strong>FLIX26</strong></div>
        </div>
        <div className="filters">
          <label className="search-field"><span aria-hidden="true">⌕</span><input aria-label="Buscar por título" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="Buscar por título…" /></label>
          <label className="select-field"><span className="sr-only">Género</span><select value={genre} onChange={(event) => { setGenre(event.target.value); setPage(1); }}><option value="">Todos los géneros</option>{[...new Set(movies.flatMap((movie) => Array.isArray(movie.genres) ? movie.genres : []))].sort().map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          <label className="select-field year-field"><span className="sr-only">Año</span><input aria-label="Filtrar por año" inputMode="numeric" value={year} onChange={(event) => { setYear(event.target.value); setPage(1); }} placeholder="Año" maxLength={4} /></label>
          <span className="result-count">{catalogLoading ? "CARGANDO…" : `${movies.length} TÍTULOS`}</span>
        </div>
        {catalogLoading ? <div className="loading-panel">Cargando catálogo…</div> : movies.length ? <div className="movie-grid catalog-grid">{movies.map((movie) => <MovieCard key={movie._id} movie={movie} />)}</div> : <div className="empty-catalog">No encontramos películas con esos filtros.</div>}
        <div className="pagination">
          <button type="button" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>← Anterior</button>
          <span>PÁGINA <strong>{page}</strong> DE {Math.max(1, Math.ceil(total / 20))}</span>
          <button type="button" disabled={page >= Math.ceil(total / 20)} onClick={() => setPage((current) => current + 1)}>Siguiente →</button>
        </div>
      </section>

      {featuredDetail?.reviews?.length > 0 && (
        <section className="recent-reviews" aria-labelledby="recent-reviews-title">
          <div className="section-shell recent-reviews__inner">
            <div><p className="eyebrow">VOCES DE LA COMUNIDAD</p><h2 id="recent-reviews-title">Después de los créditos.</h2><p className="section-subtitle">Reseñas recientes de {featuredMovie?.title}.</p></div>
            <div className="recent-reviews__grid">{featuredDetail.reviews.slice(0, 2).map((review) => <ReviewCard key={review._id} review={review} />)}</div>
          </div>
        </section>
      )}

      <aside className="quick-dock" aria-label="Accesos rápidos">
        <a href="#recommendations" aria-label="Ir a recomendaciones" title="Recomendaciones">✦</a>
        <a href="#catalog" aria-label="Ir al catálogo" title="Catálogo">⌕</a>
        <a href="#system" aria-label="Ver estado de curación" title="Estado del sistema">◉</a>
      </aside>
    </main>
  );
}