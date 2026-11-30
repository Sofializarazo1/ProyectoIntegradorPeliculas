"use client";

import { useCallback, useEffect, useState } from "react";

function pretty(value) {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return String(value);
}

export default function AuditPage() {
  const [summary, setSummary] = useState([]);
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [statusResponse, summaryResponse, logsResponse] = await Promise.all([
        fetch("/api/status", { cache: "no-store" }),
        fetch("/api/audit/summary", { cache: "no-store" }),
        fetch(`/api/audit/logs?page=${page}&limit=20${category ? `&category=${encodeURIComponent(category)}` : ""}`, { cache: "no-store" })
      ]);
      if (!statusResponse.ok || !summaryResponse.ok || !logsResponse.ok) throw new Error("No se pudo consultar el registro de auditoría.");
      const [state, overview, detail] = await Promise.all([statusResponse.json(), summaryResponse.json(), logsResponse.json()]);
      setStatus(state);
      setSummary(overview.items || []);
      setLogs(detail.items || []);
      setTotal(detail.total || 0);
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, [page, category]);

  useEffect(() => { load(); }, [load]);
  const maxCount = Math.max(...summary.map((entry) => entry.count), 1);
  const anomalyTotal = summary.reduce((sum, entry) => sum + entry.count, 0);

  return (
    <main className="audit-page content-wrap">
      <div className="audit-kicker"><span className="eyebrow-line" /> REGISTRO DEL SISTEMA <span>DCIC / AUDIT</span></div>
      <div className="audit-title-row"><div><p className="eyebrow">OBSERVABILIDAD · SANEAMIENTO</p><h1>Auditoría<span className="accent-dot">.</span></h1><p className="section-subtitle">Correcciones determinísticas e imputaciones registradas durante la curación.</p></div><button className="refresh-button" onClick={load}>↻ Actualizar</button></div>
      {status && !status.data_cleaned && <div className="curation-banner"><span className="spinner" /><div><strong>Curación de Datos en Proceso</strong><p>El tablero detallado se completará al avanzar el saneamiento.</p></div><span className="curation-state">{status.cleaning_status}</span></div>}
      {error && <div className="notice-error" role="alert">{error}</div>}
      <section className="audit-stats">
        <article className="stat-card stat-total"><span>REGISTROS DE AUDITORÍA</span><strong>{anomalyTotal.toLocaleString("es-AR")}</strong><small>Correcciones y descartes registrados</small></article>
        <article className="stat-card"><span>CATEGORÍAS</span><strong>{summary.length}</strong><small>Tipos de intervención</small></article>
        <article className="stat-card"><span>ESTADO DE CURACIÓN</span><strong className="status-value">{status?.cleaning_status || "—"}</strong><small>{status?.data_cleaned ? "Datos listos" : "Proceso pendiente o en curso"}</small></article>
      </section>
      <section className="audit-overview">
        <div className="audit-panel-heading"><div><p className="eyebrow">VISTA GENERAL</p><h2>Correcciones por categoría</h2></div><span>{summary.length} CATEGORÍAS</span></div>
        {summary.length ? <div className="bar-chart">{summary.map((entry) => <div className="bar-row" key={entry.category}><span className="bar-label">{entry.category.replaceAll("_", " ")}</span><div className="bar-track"><div className="bar-fill" style={{ width: `${Math.max(2, (entry.count / maxCount) * 100)}%` }} /></div><strong>{entry.count.toLocaleString("es-AR")}</strong></div>)}</div> : <div className="empty-note">{loading ? "Cargando categorías…" : "Todavía no hay correcciones registradas."}</div>}
      </section>
      <section className="audit-table-section">
        <div className="audit-panel-heading"><div><p className="eyebrow">TRAZABILIDAD</p><h2>Antes vs. Después</h2></div><label className="select-field"><span className="sr-only">Filtrar por categoría</span><select value={category} onChange={(event) => { setCategory(event.target.value); setPage(1); }}><option value="">Todas las categorías</option>{summary.map((entry) => <option key={entry.category} value={entry.category}>{entry.category}</option>)}</select></label></div>
        {loading ? <div className="loading-panel">Cargando registros…</div> : logs.length ? <div className="audit-log-list">{logs.map((log) => <article className="audit-log" key={log._id}><div className="audit-log-meta"><span className="category-chip">{log.category}</span><span>{log.collection}.{log.field}</span><time>{log.timestamp ? new Date(log.timestamp).toLocaleString("es-AR") : ""}</time></div><div className="before-after"><div><span>ANTES</span><pre>{pretty(log.before)}</pre></div><span className="change-arrow">→</span><div><span>DESPUÉS</span><pre>{pretty(log.after)}</pre></div></div>{log.llm_justification && <p className="llm-justification"><strong>Justificación de imputación</strong>{log.llm_justification}{log.provider && <span> · Proveedor: {log.provider}</span>}{log.method && <span> · Método: {log.method}</span>}{log.model && <span> · Modelo: {log.model}</span>}{log.fallback_reason && <span> · Motivo del fallback: {log.fallback_reason}</span>}</p>}<p className="rule-note">Regla: {log.rule || log.method || "—"}</p></article>)}</div> : <div className="empty-note">{status?.data_cleaned ? "No hay registros para este filtro." : "Los registros aparecerán cuando avance la curación."}</div>}
        <div className="pagination audit-pagination"><button disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>← Anterior</button><span>{total.toLocaleString("es-AR")} registros · página {page}</span><button disabled={page * 20 >= total} onClick={() => setPage((current) => current + 1)}>Siguiente →</button></div>
      </section>
    </main>
  );
}
