"use client";
import { useEffect, useState } from "react";
import MoviePoster from "../../components/MoviePoster";

export default function ProfilePage() {
  const [userId, setUserId] = useState("usr_0001");
  const [stats, setStats] = useState(null);
  const [watchlist, setWatchlist] = useState([]);
  const [userReviews, setUserReviews] = useState([]); // <-- NUEVO ESTADO
  const [activeTab, setActiveTab] = useState("resumen");

  useEffect(() => {
    const saved = window.localStorage.getItem("dcic-user-id");
    if (saved) setUserId(saved);
  }, []);

  useEffect(() => {
    if (!userId) return;
    // Estadísticas
    fetch(`/api/profile/${userId}`).then(r => r.json()).then(setStats).catch(console.error);
    // Watchlist
    fetch(`/api/watchlist/${userId}`).then(r => r.json()).then(d => setWatchlist(d.items || [])).catch(console.error);
    // Reseñas del usuario
    fetch(`/api/profile/${userId}/reviews`).then(r => r.json()).then(d => setUserReviews(d.items || [])).catch(console.error);
  }, [userId]);

  return (
    <main className="content-wrap" style={{ padding: "40px 20px", maxWidth: 1000, margin: "0 auto" }}>
      <a className="back-link" href="/">← Volver al catálogo</a>
      <h1 style={{ fontSize: "3rem", margin: "20px 0" }}>Mi Perfil: {userId}</h1>
      
      {/* Pestañas de navegación */}
      <div style={{ display: "flex", gap: "16px", borderBottom: "1px solid #333", marginBottom: "24px" }}>
        {["resumen", "mis-resenas", "por-ver"].map(tab => (
          <button 
            key={tab} 
            onClick={() => setActiveTab(tab)}
            style={{ padding: "10px 20px", background: "transparent", border: "none", borderBottom: activeTab === tab ? "2px solid #fff" : "none", color: activeTab === tab ? "#fff" : "#888", cursor: "pointer", fontSize: "16px", fontWeight: activeTab === tab ? "bold" : "normal" }}
          >
            {tab === "resumen" ? "Resumen" : tab === "mis-resenas" ? "Mis Reseñas" : "Por Ver"}
          </button>
        ))}
      </div>

      {/* Pestaña: Resumen */}
      {activeTab === "resumen" && stats && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "20px" }}>
          <div style={{ background: "#1a1a1a", padding: "20px", borderRadius: "8px", border: "1px solid #333" }}>
            <h3 style={{ color: "#888", fontSize: "14px", marginBottom: "8px" }}>Películas Reseñadas</h3>
            <p style={{ fontSize: "32px", margin: 0 }}>{stats.total_reviews}</p>
          </div>
          <div style={{ background: "#1a1a1a", padding: "20px", borderRadius: "8px", border: "1px solid #333" }}>
            <h3 style={{ color: "#888", fontSize: "14px", marginBottom: "8px" }}>Calificación Promedio</h3>
            <p style={{ fontSize: "32px", margin: 0 }}>★ {stats.avg_rating}</p>
          </div>
          <div style={{ background: "#1a1a1a", padding: "20px", borderRadius: "8px", border: "1px solid #333" }}>
            <h3 style={{ color: "#888", fontSize: "14px", marginBottom: "8px" }}>En "Por Ver"</h3>
            <p style={{ fontSize: "32px", margin: 0 }}>{stats.watchlist_count}</p>
          </div>
        </div>
      )}

      {/* Pestaña: Mis Reseñas (ACTUALIZADA) */}
      {activeTab === "mis-resenas" && (
        <div>
          {userReviews.length === 0 ? (
            <p style={{ color: "#888" }}>Todavía no hiciste ninguna reseña.</p>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: "20px" }}>
              {userReviews.map((review) => (
                <div key={review._id} style={{ background: "#1a1a1a", padding: "16px", borderRadius: "8px", border: "1px solid #333", display: "flex", gap: "16px" }}>
                  <div style={{ width: "80px", flexShrink: 0 }}>
                    <MoviePoster src={review.movie?.poster} title={review.movie?.title} sizes="80px" />
                  </div>
                  <div>
                    <h3 style={{ margin: "0 0 8px 0", fontSize: "16px" }}>
                      <a href={`/movies/${review.movie_id}`} style={{ color: "#fff", textDecoration: "none" }}>
                        {review.movie?.title} ({review.movie?.year})
                      </a>
                    </h3>
                    <p style={{ color: "#F5C518", margin: "0 0 8px 0", fontSize: "14px" }}>
                      {"★".repeat(review.rating || 0)}{"☆".repeat(5 - (review.rating || 0))}
                    </p>
                    <p style={{ color: "#ccc", fontSize: "13px", margin: 0, display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                      {review.comment || "Sin comentario"}
                    </p>
                    <a href={`/movies/${review.movie_id}`} style={{ display: "inline-block", marginTop: "8px", fontSize: "12px", color: "#4CAF50" }}>
                      Ver en el catálogo →
                    </a>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Pestaña: Por Ver */}
      {activeTab === "por-ver" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: "16px" }}>
          {watchlist.length === 0 ? <p style={{ color: "#888" }}>No tenés películas en tu lista "Por ver" todavía.</p> : watchlist.map(item => (
            <div key={item._id} style={{ textAlign: "center" }}>
              <MoviePoster src={item.movie?.poster} title={item.movie?.title} sizes="160px" />
              <p style={{ marginTop: "8px", fontSize: "14px" }}>{item.movie?.title}</p>
              <a href={`/movies/${item.movie_id}`} style={{ fontSize: "12px", color: "#4CAF50", textDecoration: "underline" }}>Ir a reseñar</a>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}