// ===== AI module =====
// Single source of truth for everything LLM-related: provider registry,
// per-task provider resolution, low-level transports, and the unified
// llmCall entry point. No dependency on the memory module — callers
// that need task-specific preferences pass them in via opts.

export const DEFAULT_MODEL = "llama-3.3-70b-versatile";
export const DEFAULT_API_URL = "https://api.groq.com/openai/v1/chat/completions";

// Adding a new provider is one entry here — no callsite changes.
export const PROVIDERS = {
  groq:       { name: "Groq",       shape: "openai", url: "https://api.groq.com/openai/v1/chat/completions",  defaultModel: "llama-3.3-70b-versatile",                          models: ["llama-3.3-70b-versatile","llama-3.1-8b-instant","meta-llama/llama-4-scout-17b-16e-instruct","meta-llama/llama-4-maverick-17b-128e-instruct","qwen/qwen-3-32b"], keyHint: "gsk_...", keyUrl: "https://console.groq.com/keys" },
  openai:     { name: "OpenAI",     shape: "openai", url: "https://api.openai.com/v1/chat/completions",       defaultModel: "gpt-4o-mini",                                       models: ["gpt-4o","gpt-4o-mini","gpt-4-turbo","gpt-3.5-turbo"], keyHint: "sk-...", keyUrl: "https://platform.openai.com/api-keys" },
  together:   { name: "Together",   shape: "openai", url: "https://api.together.xyz/v1/chat/completions",     defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",           models: ["meta-llama/Llama-3.3-70B-Instruct-Turbo","mistralai/Mixtral-8x7B-Instruct-v0.1","Qwen/Qwen2.5-72B-Instruct-Turbo"], keyHint: "Paste your Together API key", keyUrl: "https://api.together.xyz/settings/api-keys" },
  openrouter: { name: "OpenRouter", shape: "openai", url: "https://openrouter.ai/api/v1/chat/completions",    defaultModel: "openai/gpt-oss-20b:free",                           models: ["openai/gpt-oss-20b:free","meta-llama/llama-4-maverick:free","deepseek/deepseek-chat-v3:free","qwen/qwen3-235b:free","nvidia/nemotron-nano-12b-v2-vl:free","openrouter/auto"], keyHint: "sk-or-...", keyUrl: "https://openrouter.ai/keys" },
  ollama:     { name: "Ollama",     shape: "openai", url: "http://localhost:11434/v1/chat/completions",       defaultModel: "llama3.2",                                          models: [], keyHint: "Leave blank for local", localOnly: true },
  lmstudio:   { name: "LM Studio",  shape: "openai", url: "http://localhost:1234/v1/chat/completions",        defaultModel: "",                                                  models: [], keyHint: "Leave blank for local", localOnly: true },
  gemini:     { name: "Gemini",     shape: "gemini", url: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-2.0-flash",                                  models: ["gemini-2.0-flash","gemini-2.0-flash-lite","gemini-1.5-pro","gemini-1.5-flash"], keyHint: "AIzaSy...", keyUrl: "https://aistudio.google.com/apikey" },
  custom:     { name: "Custom",     shape: "openai", url: "",                                                 defaultModel: "",                                                  models: [], keyHint: "Paste your API key" },
};

export const AI_PROVIDERS_KEY = "aiProviders";

// In-memory cache invalidated when the storage key changes.
let _providersCache = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && AI_PROVIDERS_KEY in changes) _providersCache = null;
});

export async function getAiProviders() {
  if (_providersCache) return _providersCache;
  const { [AI_PROVIDERS_KEY]: cfg } = await chrome.storage.local.get(AI_PROVIDERS_KEY);
  _providersCache = cfg || { active: "", providers: {} };
  return _providersCache;
}

async function saveAiProviders(cfg) {
  _providersCache = cfg;
  await chrome.storage.local.set({ [AI_PROVIDERS_KEY]: cfg });
}

export async function setActiveProvider(id) {
  const cfg = await getAiProviders();
  if (!cfg.providers[id]) throw new Error("Provider not saved: " + id);
  await saveAiProviders({ ...cfg, active: id });
}

export async function saveProvider({ id, key, model, url }) {
  if (!PROVIDERS[id]) throw new Error("Unknown provider: " + id);
  const cfg = await getAiProviders();
  const prior = cfg.providers[id] || {};
  // Empty key on an existing entry = "keep existing key". This lets the
  // edit form change model/url without re-entering the API key.
  const resolvedKey = key !== undefined && key !== "" ? key : (prior.key || "");
  const entry = {
    key: resolvedKey,
    model: model || PROVIDERS[id].defaultModel || "",
    ...(id === "custom" && url ? { url } : {}),
    addedAt: prior.addedAt || Date.now()
  };
  const next = {
    ...cfg,
    providers: { ...cfg.providers, [id]: entry },
    active: cfg.active || id, // first save becomes active automatically
  };
  await saveAiProviders(next);
  return next;
}

export async function removeProvider(id) {
  const cfg = await getAiProviders();
  if (!cfg.providers[id]) return cfg;
  const { [id]: _gone, ...remaining } = cfg.providers;
  let active = cfg.active;
  if (active === id) active = Object.keys(remaining)[0] || "";
  const next = { ...cfg, providers: remaining, active };
  await saveAiProviders(next);
  return next;
}

/** Resolve which provider config should be used for a given task.
 *
 *  Returns `{ providerId, key, model, url, shape }` or null.
 *
 *  task:
 *    "generate"  → active provider
 *    "strategy"  → Gemini if saved else active (dual-AI analyst pass)
 *    "distill"   → opts.distillationModel if saved else active
 *
 *  The "distill" path used to read memoryPrefs itself; the caller now
 *  passes the preference so this module has no dependency on memory.
 */
export async function pickProviderForTask(task = "generate", opts = {}) {
  const cfg = await getAiProviders();
  const resolve = (id) => {
    const entry = cfg.providers[id];
    if (!entry || !PROVIDERS[id]) return null;
    const def = PROVIDERS[id];
    return {
      providerId: id,
      key: entry.key,
      model: entry.model || def.defaultModel,
      url: id === "custom" ? entry.url : def.url,
      shape: def.shape,
    };
  };

  if (task === "strategy") return resolve("gemini") || resolve(cfg.active);

  if (task === "distill") {
    const chosen = opts.distillationModel;
    if (chosen && cfg.providers[chosen]) return resolve(chosen);
    return resolve(cfg.active);
  }

  return resolve(cfg.active);
}

export function providerCatalog() {
  return Object.fromEntries(
    Object.entries(PROVIDERS).map(([id, p]) => [id, {
      id, name: p.name, shape: p.shape, models: p.models,
      defaultModel: p.defaultModel, keyHint: p.keyHint,
      keyUrl: p.keyUrl, localOnly: !!p.localOnly,
      needsUrl: id === "custom",
    }])
  );
}

// ===== Low-level transports =====

export async function callGemini({ key, model, baseUrl, prompt }) {
  const url = `${baseUrl || "https://generativelanguage.googleapis.com/v1beta"}/models/${model || "gemini-2.0-flash"}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.8, maxOutputTokens: 1024 },
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const fallback = body?.error?.message || `Gemini API error ${res.status}`;
    throw new Error("Gemini: " + getStatusErrorMessage(res.status, fallback));
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Empty response from Gemini.");
  return text;
}

export async function callOpenAILike({ key, model, url, prompt }) {
  const headers = { "Content-Type": "application/json" };
  if (key) headers["Authorization"] = "Bearer " + key;
  const res = await fetch(url || DEFAULT_API_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.9,
      max_tokens: 2048,
      // Suppress chain-of-thought OUTPUT across providers. We can't
      // forbid the model from reasoning (some OpenRouter endpoints reject
      // `reasoning.enabled: false` with 400 — reasoning is mandatory on
      // those models). What we CAN do is ask the model to reason
      // internally but not return the trace, and keep effort low so the
      // model doesn't burn its token budget on CoT before answering.
      //
      // - `reasoning.exclude: true`  → OpenRouter: emit content only, drop the CoT trace
      // - `reasoning.effort: "low"`  → OpenRouter / OpenAI o-series: minimum CoT
      // - `reasoning_effort: "low"`  → OpenAI direct (older field name)
      // - `enable_thinking: false`   → Qwen / Alibaba (different field, ignored elsewhere)
      // Unknown fields are silently ignored by providers that don't recognise them.
      reasoning: { exclude: true, effort: "low" },
      reasoning_effort: "low",
      enable_thinking: false,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const fallback = body?.error?.message || `API error ${res.status}`;
    throw new Error(getStatusErrorMessage(res.status, fallback));
  }
  const data = await res.json();
  const choice = data?.choices?.[0];
  const text = choice?.message?.content;
  // Reasoning models can stream their chain-of-thought into a separate
  // `reasoning` field and only emit the final answer into `content` after
  // CoT completes. If max_tokens cuts them off mid-CoT, content is null /
  // empty AND finish_reason is "length". Surface that specifically so the
  // user knows to pick a non-reasoning model (or up the token budget),
  // instead of "Empty response from API" which masks the real cause.
  if (!text) {
    const finish = choice?.finish_reason || choice?.native_finish_reason || "";
    const reasoning = choice?.message?.reasoning;
    if (reasoning && finish === "length") {
      throw new Error(
        "Model exhausted token budget while reasoning and never produced an answer. " +
        "This often happens with chain-of-thought models — pick a non-reasoning model in Settings."
      );
    }
    if (reasoning) {
      throw new Error("Model returned reasoning trace but no final answer. Try a different model.");
    }
    throw new Error("Empty response from API. Try a different topic or model.");
  }
  return text;
}

/** Single LLM entry point. Picks provider based on task + opts, delegates
 *  to the right transport, returns the raw text response. Throws if no
 *  provider is configured for the task. */
export async function llmCall(prompt, { task = "generate", ...opts } = {}) {
  const cfg = await pickProviderForTask(task, opts);
  if (!cfg) {
    throw new Error(
      "No AI provider configured. Open the extension and add an API key in Settings."
    );
  }
  if (cfg.shape === "gemini") {
    return callGemini({ key: cfg.key, model: cfg.model, baseUrl: cfg.url, prompt });
  }
  return callOpenAILike({ key: cfg.key, model: cfg.model, url: cfg.url, prompt });
}

/** Dual-AI analyst pass — uses Gemini when saved, else falls back to active. */
export async function getDualAiStrategy(subreddit, topic, mode) {
  const sub = subreddit.replace(/^r\//, "");
  const analysisPrompt = [
    `You are a Reddit strategy expert. Analyze this context and create a brief for a content writer.`,
    ``,
    `Subreddit: r/${sub}`,
    `Mode: ${mode} (${mode === "titles" ? "post titles" : mode === "post" ? "post body" : "comment reply"})`,
    `Context:`,
    `"""`,
    topic.slice(0, 2000),
    `"""`,
    ``,
    `Analyze and output a STRATEGY BRIEF with these sections:`,
    ``,
    `1. SUBREDDIT CULTURE: What tone/style works on r/${sub}? What gets upvotes vs downvotes?`,
    `2. CONTEXT ANALYSIS: What is this post/thread about? What's the sentiment? What are people reacting to?`,
    `3. WINNING ANGLE: What specific angle/approach would get the most engagement? Be specific.`,
    `4. TONE RECOMMENDATION: Exact tone to use (casual, technical, sarcastic, wholesome, etc.) and why.`,
    `5. KEY POINTS: 2-3 specific things the content MUST mention or reference to sound authentic.`,
    `6. AVOID: Things that would get downvoted or sound fake on this subreddit.`,
    ``,
    `Be concise. This brief will be passed to another AI to write the actual content.`,
  ].join("\n");
  return llmCall(analysisPrompt, { task: "strategy" });
}

/** Translate an HTTP status into a human-readable error message. Prefers
 *  the API's own message; the canned text is a fallback for empty bodies. */
export function getStatusErrorMessage(status, fallbackMsg) {
  if (fallbackMsg) return fallbackMsg;
  const STATUS_ERRORS = {
    429: "Rate limited or quota exceeded. Check API plan + billing, or wait 30-60s.",
    401: "Invalid API key. Check Settings.",
    403: "Access denied. Check API permissions.",
    503: "API server overloaded. Try again or switch provider.",
    502: "API server overloaded. Try again or switch provider.",
    404: "Model not found. Check Settings.",
    413: "Request too large. Try shorter text.",
  };
  return STATUS_ERRORS[status] || `API error ${status}`;
}
