"use strict";

const { createBatchPrompt } = require("./rating-batch");

/**
 * Agente Generador: propone ratings para un lote de reseñas.
 */
async function generateRatings(records, inferBatch) {
  const result = await inferBatch(records);
  return result.ratings;
}

/**
 * Agente Verificador: audita las propuestas del generador.
 * Usa createBatchPrompt con un "record" artificial cuyo review es el prompt del verificador.
 */
async function verifyRatings(records, proposals, inferBatch) {
  const verificationPrompt = [
    "You are a strict verifier of movie review ratings.",
    "For each review and its proposed rating, decide if the rating is COHERENT with the review text.",
    "Consider: sarcasm, mixed sentiment, cultural references, ambiguity.",
    "Return a JSON array with one object per review:",
    '{"id":"...", "accepted": true|false, "reason":"brief explanation"}',
    `Reviews: ${JSON.stringify(records.map((r, i) => ({
      id: r.id,
      review: r.review,
      proposed_rating: proposals[i]?.imputed_rating,
      proposed_reason: proposals[i]?.reason
    })))}`
  ].join("\n");

  // Truco: usamos un "record" artificial cuyo review es el prompt del verificador
  const fakeRecords = records.map((r, i) => ({
    id: r.id,
    user_id: r.user_id,
    item_id: r.item_id,
    item_title: r.item_title,
    categories: r.categories,
    review: i === 0 ? verificationPrompt : "" 
  }));

  const result = await inferBatch(fakeRecords);
  const rawText = result.ratings?.[0]?.reason || "[]";
  return parseVerifierResponse(rawText);
}

function parseVerifierResponse(text) {
  try {
    const cleaned = String(text).trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "");
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => ({
      id: String(v.id || ""),
      accepted: Boolean(v.accepted),
      reason: String(v.reason || "")
    }));
  } catch {
    return [];
  }
}

/**
 * Orquestador: coordina generador + verificador en bucle.
 */
async function runAgenticImputation(records, inferBatch, { maxAttempts = 3 } = {}) {
  const results = [];
  for (const record of records) {
    let accepted = false;
    let lastProposal = null;
    let lastVerification = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const [proposal] = await generateRatings([record], inferBatch);
        lastProposal = proposal;
        const [verification] = await verifyRatings([record], [proposal], inferBatch);
        lastVerification = verification;
        if (verification?.accepted) {
          accepted = true;
          results.push({
            id: record.id,
            imputed_rating: proposal.imputed_rating,
            confidence: proposal.confidence,
            reason: proposal.reason,
            method: "agentic_llm",
            attempts: attempt,
            verification: verification.reason,
            accepted: true
          });
          break;
        }
      } catch (error) {
        lastProposal = lastProposal || { reason: `Error: ${error.message}` };
        lastVerification = lastVerification || { reason: "Error en verificación" };
      }
    }
    if (!accepted) {
      results.push({
        id: record.id,
        imputed_rating: null,
        confidence: "low",
        reason: lastProposal?.reason || "No se pudo inferir",
        method: "agentic_llm",
        attempts: maxAttempts,
        verification: lastVerification?.reason || "Rechazado",
        accepted: false,
        needs_human_review: true
      });
    }
  }
  return results;
}

module.exports = { runAgenticImputation, generateRatings, verifyRatings };