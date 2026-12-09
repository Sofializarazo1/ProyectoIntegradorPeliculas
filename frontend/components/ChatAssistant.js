"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

const SUGGESTIONS = [
  "¿Qué puedo hacer en FLIX26?",
  "Recomiéndame ciencia ficción",
  "¿Qué información tienen las películas?"
];

export default function ChatAssistant() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const feedRef = useRef(null);
  const currentMovieId = pathname?.match(/^\/movies\/([a-f\d]{24})$/i)?.[1] || null;

  useEffect(() => {
    if (open && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [open, messages, sending]);

  async function sendQuestion(question) {
    const content = question.trim();
    if (!content || sending) return;

    const conversation = [...messages, { role: "user", content }].slice(-10);
    setMessages(conversation);
    setDraft("");
    setError("");
    setSending(true);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: conversation, movieId: currentMovieId })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "No se pudo enviar el mensaje.");
      if (typeof payload.answer !== "string" || !payload.answer.trim()) {
        throw new Error("El asistente devolvió una respuesta vacía.");
      }
      setMessages([...conversation, { role: "assistant", content: payload.answer.trim() }].slice(-12));
    } catch (sendError) {
      setMessages(conversation);
      setError(sendError.message);
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    sendQuestion(draft);
  }

  return (
    <aside className="chat-assistant" aria-label="Asistente de FLIX26">
      {open && (
        <section className="chat-assistant__panel" aria-label="Chat sobre FLIX26 y su catálogo">
          <header className="chat-assistant__header">
            <span className="chat-assistant__mark" aria-hidden="true">✦</span>
            <div>
              <strong>ASISTENTE FLIX26</strong>
              <span>CATÁLOGO · CINE · DESCUBRIMIENTO</span>
            </div>
            <button type="button" className="chat-assistant__close" onClick={() => setOpen(false)} aria-label="Cerrar chat">×</button>
          </header>

          <div className="chat-assistant__messages" ref={feedRef} aria-live="polite">
            {messages.length === 0 ? (
              <div className="chat-assistant__welcome">
                <span className="eyebrow">UNA GUÍA PARA TU PRÓXIMA HISTORIA</span>
                <p>Hola. Puedo ayudarte a recorrer FLIX26 y encontrar películas en el catálogo.</p>
                <div className="chat-assistant__suggestions">
                  {SUGGESTIONS.map((suggestion) => (
                    <button type="button" key={suggestion} onClick={() => sendQuestion(suggestion)} disabled={sending}>
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
            ) : messages.map((message, index) => (
              <p className={`chat-assistant__message chat-assistant__message--${message.role}`} key={`${index}-${message.role}`}>
                {message.content}
              </p>
            ))}
            {sending && <p className="chat-assistant__typing" role="status">Consultando el catálogo…</p>}
          </div>

          {error && <p className="chat-assistant__error" role="alert">{error}</p>}

          <form className="chat-assistant__form" onSubmit={handleSubmit}>
            <label className="sr-only" htmlFor="chat-assistant-input">Escribe tu pregunta</label>
            <textarea
              id="chat-assistant-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  sendQuestion(draft);
                }
              }}
              maxLength={1200}
              placeholder="Pregunta sobre una película…"
              rows={2}
              disabled={sending}
            />
            <button type="submit" disabled={sending || !draft.trim()} aria-label="Enviar mensaje">
              {sending ? "…" : "↑"}
            </button>
          </form>
          <p className="chat-assistant__note">Respuestas generadas con Groq y datos del catálogo.</p>
        </section>
      )}

      <button
        type="button"
        className="chat-assistant__toggle"
        onClick={() => setOpen((isOpen) => !isOpen)}
        aria-expanded={open}
        aria-label={open ? "Cerrar asistente" : "Abrir asistente FLIX26"}
      >
        <span aria-hidden="true">{open ? "×" : "✦"}</span>
        <span>{open ? "Cerrar" : "Pregúntale al cine"}</span>
      </button>
    </aside>
  );
}
