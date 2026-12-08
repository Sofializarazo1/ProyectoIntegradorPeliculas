"use strict";

const {
  createBatchPrompt,
  isDailyQuotaExceeded,
  isRequestTimeout,
  parseBatchRatings
} = require("./rating-batch");

const DEFAULT_PROVIDER_ORDER = ["gemini", "groq", "openrouter"];
const providerRequestQueues = new Map();
const lastProviderRequestAt = new Map();

class ProviderRequestError extends Error {
  constructor(provider, message, { status = null, timeout = false, network = false, dailyQuota = false } = {}) {
    super(message);
    this.name = "ProviderRequestError";
    this.provider = provider;
    this.status = status;
    this.timeout = timeout;
    this.network = network;
    this.dailyQuota = dailyQuota;
  }
}

function resolveProviderOrder(environment) {
  if (environment.LLM_PROVIDER === "none") return [];
  const configuredOrder = environment.LLM_PROVIDER_ORDER
    ? environment.LLM_PROVIDER_ORDER.split(",").map((provider) => provider.trim().toLowerCase()).filter(Boolean)
    : [
      (environment.LLM_PROVIDER || "gemini").toLowerCase(),
      ...DEFAULT_PROVIDER_ORDER
    ];
  const order = [...new Set(configuredOrder)];
  const supported = new Set([
    ...DEFAULT_PROVIDER_ORDER,
    "openai",
    "openai-compatible",
    "ollama"
  ]);
  const invalid = order.find((provider) => !supported.has(provider));
  if (invalid) throw new Error(`Unsupported LLM provider in LLM_PROVIDER_ORDER: ${invalid}`);
  return order;
}

function buildProviderConfigs(environment) {
  const legacyProvider = (environment.LLM_PROVIDER || "gemini").toLowerCase();
  const configuredInterval = Number.parseInt(environment.GEMINI_MIN_REQUEST_INTERVAL_MS || "12500", 10);
  const geminiInterval = Number.isInteger(configuredInterval) && configuredInterval > 0
    ? configuredInterval
    : 12500;
  const order = resolveProviderOrder(environment);
  return order.flatMap((name) => {
    const legacyKey = environment.LLM_API_KEY || "";
    const configs = {
      gemini: {
        name,
        endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(environment.GEMINI_MODEL || environment.LLM_MODEL || "gemini-2.5-flash")}:generateContent`,
        model: environment.GEMINI_MODEL || environment.LLM_MODEL || "gemini-2.5-flash",
        apiKey: environment.GEMINI_API_KEY || (legacyProvider === "gemini" ? legacyKey : ""),
        format: "gemini",
        minRequestIntervalMs: geminiInterval
      },
      groq: {
        name,
        endpoint: "https://api.groq.com/openai/v1/chat/completions",
        model: environment.GROQ_MODEL || "openai/gpt-oss-120b",
        apiKey: environment.GROQ_API_KEY || "",
        format: "openai-compatible"
      },
      openrouter: {
        name,
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
        model: environment.OPENROUTER_MODEL || "openai/gpt-oss-120b",
        apiKey: environment.OPENROUTER_API_KEY || "",
        format: "openai-compatible"
      },
      openai: {
        name,
        endpoint: environment.LLM_API_URL || "https://api.openai.com/v1/chat/completions",
        model: environment.LLM_MODEL || "gpt-4o-mini",
        apiKey: environment.OPENAI_API_KEY || (legacyProvider === "openai" ? legacyKey : ""),
        format: "openai-compatible"
      },
      "openai-compatible": {
        name,
        endpoint: environment.LLM_API_URL || "",
        model: environment.LLM_MODEL || "",
        apiKey: legacyKey,
        format: "openai-compatible"
      },
      ollama: {
        name,
        endpoint: environment.OLLAMA_URL || "http://host.docker.internal:11434/api/generate",
        model: environment.LLM_MODEL || "",
        apiKey: "",
        format: "ollama"
      }
    };
    const config = configs[name];
    if (!config.endpoint || !config.model || (name !== "ollama" && !config.apiKey)) return [];
    return [config];
  });
}

function isProviderFallbackError(error) {
  return error?.status === 429 ||
    error?.status === 408 ||
    error?.status === 504 ||
    (Number.isInteger(error?.status) && error.status >= 500) ||
    error?.timeout === true ||
    error?.network === true ||
    isRequestTimeout(error);
}

function createProviderFallback(providers, invokeProvider) {
  const exhaustedProviders = new Map();
  return async function inferWithFallback(records) {
    for (const provider of providers) {
      if (exhaustedProviders.has(provider.name)) continue;
      try {
        const result = await invokeProvider(provider, records);
        return { provider, ...result };
      } catch (error) {
        if (!isProviderFallbackError(error)) throw error;
        const reason = error.dailyQuota
          ? "daily quota"
          : error.status
            ? `HTTP ${error.status}`
            : error.timeout
              ? "timeout"
              : "network failure";
        exhaustedProviders.set(provider.name, reason);
      }
    }
    const details = exhaustedProviders.size
      ? [...exhaustedProviders.entries()].map(([name, reason]) => `${name} (${reason})`).join(", ")
      : "no configured provider has credentials";
    const error = new Error(`All configured LLM providers are unavailable: ${details}`);
    error.code = "LLM_PROVIDERS_EXHAUSTED";
    throw error;
  };
}

async function postJson(provider, body, headers, timeoutMs, fetchImpl) {
  const interval = provider.minRequestIntervalMs || 0;
  if (interval > 0) {
    const previousQueue = providerRequestQueues.get(provider.name) || Promise.resolve();
    const scheduledRequest = previousQueue.then(async () => {
      const lastRequestAt = lastProviderRequestAt.get(provider.name) || 0;
      const delay = Math.max(0, lastRequestAt + interval - Date.now());
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      lastProviderRequestAt.set(provider.name, Date.now());
    });
    providerRequestQueues.set(provider.name, scheduledRequest.catch(() => { }));
    await scheduledRequest;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(provider.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    if (isRequestTimeout(error)) {
      throw new ProviderRequestError(provider.name, `Provider ${provider.name} timed out`, { timeout: true });
    }
    throw new ProviderRequestError(provider.name, `Provider ${provider.name} request failed`, { network: true });
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    let message = "";
    try {
      const payload = await response.json();
      message = typeof payload?.error?.message === "string" ? payload.error.message : "";
    } catch { }
    throw new ProviderRequestError(
      provider.name,
      `Provider ${provider.name} returned HTTP ${response.status}${message ? `: ${message}` : ""}`,
      {
        status: response.status,
        dailyQuota: isDailyQuotaExceeded(response.status, message)
      }
    );
  }
  return response.json();
}

function geminiResponseSchema() {
  return {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        id: { type: "STRING" },
        imputed_rating: { type: "NUMBER" },
        confidence: { type: "STRING", enum: ["high", "medium", "low"] },
        reason: { type: "STRING" }
      },
      required: ["id", "imputed_rating", "confidence", "reason"]
    }
  };
}

async function invokeProvider(provider, records, timeoutMs, fetchImpl = fetch) {
  const prompt = createBatchPrompt(records);
  const headers = { "Content-Type": "application/json" };
  let body;
  if (provider.format === "gemini") {
    headers["x-goog-api-key"] = provider.apiKey;
    body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: geminiResponseSchema(),
        temperature: 0
      }
    };
  } else if (provider.format === "ollama") {
    body = { model: provider.model, prompt, format: "json", stream: false };
  } else {
    headers.Authorization = `Bearer ${provider.apiKey}`;
    body = {
      model: provider.model,
      messages: [{ role: "user", content: prompt }]
    };
  }

  const data = await postJson(provider, body, headers, timeoutMs, fetchImpl);
  const text = provider.format === "gemini"
    ? data?.candidates?.[0]?.content?.parts?.[0]?.text
    : provider.format === "ollama"
      ? data?.response
      : data?.choices?.[0]?.message?.content;
  const ratings = parseBatchRatings(text, records.map((record) => record.id));
  return { model: provider.model, ratings };
}

function createBatchInference(providers, { timeoutMs = 120000, fetchImpl = fetch } = {}) {
  return createProviderFallback(
    providers,
    async (provider, batch, options = {}) => {
      // Si el options dice 'translate', usamos un prompt distinto
      if (options.type === "translate") {
        return invokeTranslateProvider(provider, batch, timeoutMs, fetchImpl);
      }
      // Si no, usamos el normal de ratings
      return invokeProvider(provider, batch, timeoutMs, fetchImpl);
    }
  );
}

async function invokeTranslateProvider(provider, records, timeoutMs, fetchImpl = fetch) {
  const prompt = records[0].review; // Tomamos el prompt que armamos en el endpoint
  const headers = { "Content-Type": "application/json" };
  let body;

  if (provider.format === "gemini") {
    headers["x-goog-api-key"] = provider.apiKey;
    body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1 } // Temperatura baja para ser precisos
    };
  } else if (provider.format === "ollama") {
    body = { model: provider.model, prompt, stream: false };
  } else {
    headers.Authorization = `Bearer ${provider.apiKey}`;
    body = { model: provider.model, messages: [{ role: "user", content: prompt }] };
  }

  const data = await postJson(provider, body, headers, timeoutMs, fetchImpl);
  const text = provider.format === "gemini"
    ? data?.candidates?.[0]?.content?.parts?.[0]?.text
    : provider.format === "ollama"
      ? data?.response
      : data?.choices?.[0]?.message?.content;

  // Devolvemos el texto puro como si fuera el "reason" de un rating, para mantener el formato
  return { ratings: [{ id: "translate", imputed_rating: 5, confidence: "high", reason: text.trim() }] };
}

module.exports = {
  ProviderRequestError,
  buildProviderConfigs,
  createBatchInference,
  createProviderFallback,
  isProviderFallbackError,
  resolveProviderOrder
};
