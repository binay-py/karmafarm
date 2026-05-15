// ===== KarmaFarm service worker — v3.0 =====
// Modular split in progress. AI/LLM concerns live in modules/ai.js;
// per-sub memory + distillation + outcomes sampling live in modules/memory.js.

import {
  // Provider catalog + per-provider storage (ai* handlers + test ping)
  PROVIDERS,
  getAiProviders,
  saveProvider,
  removeProvider,
  setActiveProvider,
  providerCatalog,
  callGemini,
  callOpenAILike,
  // Used by handleProjectImportFromUrl
  pickProviderForTask,
  llmCall,
} from "./modules/ai.js";

import {
  // JSON-from-prose parser reused by handleProjectImportFromUrl
  parseDistillationJson,
  // Memory message handlers (registered in MESSAGE_HANDLERS)
  handleMemoryGetPrefs,
  handleMemorySetPrefs,
  handleMemoryGetSubProfile,
  handleMemoryListSubProfiles,
  handleMemoryUpdateProfileItem,
  handleMemoryClearSub,
  handleMemoryResetAll,
  handleMemoryGetThread,
  handleMemoryTouchThread,
  handleMemoryMarkFilled,
  handleMemoryConfirmSubmitted,
} from "./modules/memory.js";

import { studySub } from "./modules/sub-study.js";
import { installSubTracker } from "./modules/sub-tracker.js";
import { loadPersonas, savePersonas } from "./modules/persona-store.js";
import {
  withLifecycle,
  LAST_GEN_KEY, LAST_IDEAS_KEY, LAST_STUDY_KEY, LAST_PERSONAS_KEY,
} from "./modules/op-lifecycle.js";

// Pro-only licensing — webmatrices.com auth. Popup hard-gates on isPaid.
import { WebmatricesAuth } from "./modules/wm-auth.js";
import { DownloadClient }  from "./modules/wm-download.js";
const wmAuth = new WebmatricesAuth();
const wmDownload = new DownloadClient();

import {
  // Rules handler registered in MESSAGE_HANDLERS. The other reddit
  // exports (fetchHotPosts, formatHotPostsBlock,
  // looksLikePromotion) are consumed by modules/generate.js directly.
  handleGetSubredditRules,
} from "./modules/reddit.js";


import {
  // Main generation pipeline + adjacent LLM helpers — all registered
  // in MESSAGE_HANDLERS below.
  handleGenerate,
  handlePersonasSuggestFromMemory,
  handlePostIdeas,
} from "./modules/generate.js";

// (Tone map, voice rules, promo style guides, prompt builders,
//  parseResults — all live in modules/generate.js. Pro-only access
//  enforced via webmatrices.com auth, not a local premium module.)

// ===== Popup-presence detector =====
//
// Popup connects on open, disconnects on close. We use this to decide
// whether long-op completion should fire a desktop notification (popup
// closed) or stay silent (popup open — UI already updates live).
let _popupOpen = false;
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "kf_popup") return;
  _popupOpen = true;
  port.onDisconnect.addListener(() => { _popupOpen = false; });
});

/** Show a desktop notification, but only when the popup is closed.
 *  Skipped silently if `notifications` permission isn't granted or the
 *  API throws. Notifications never block the caller. */
function notifyIfPopupClosed({ id, title, message }) {
  if (_popupOpen) return;
  if (!chrome.notifications?.create) return;
  try {
    chrome.notifications.create(id || ("kf_" + Date.now()), {
      type: "basic",
      iconUrl: chrome.runtime.getURL("assets/icons/icon128.png"),
      title: title || "KarmaFarm",
      message: message || "",
      priority: 0,
    }, () => { /* swallow runtime.lastError */ });
  } catch (_) { /* */ }
}

// ===== Long-op lifecycle wrappers =====
//
// withLifecycle + storage keys live in modules/op-lifecycle.js. Here we
// just describe each long op (params/payload extractors + notification
// formatters) and wire the wrapped handlers into the message dispatcher.

const subLabel = (p) => p?.subreddit ? `r/${String(p.subreddit).replace(/^r\//, "")}` : "Reddit";

/** Server-side pay gate around handleGenerate. recordDownload returns
 *  ok:false with reason "quota_exhausted" or "unauthenticated" when the
 *  user isn't paid; we surface that as the response error so the popup
 *  can show the unlock view instead of running the LLM. The popup
 *  also hard-gates the UI on isPaid — this is defense in depth. */
async function handleGenerateGated(msg) {
  const record = await wmDownload.recordDownload({
    eventKind: "karmafarm_generate",
    payload: {
      subreddit: msg?.subreddit || "",
      mode: msg?.mode || "",
      personaId: msg?.personaId || "",
    },
    extensionVersion: chrome.runtime.getManifest().version,
  });
  if (!record.ok) {
    return {
      error: record.error || "Generation blocked.",
      paywall: record.reason === "quota_exhausted" || record.reason === "unauthenticated",
      reason: record.reason,
      upgradeUrl: record.upgradeUrl,
    };
  }
  return handleGenerate(msg);
}

const handleGenerateWithLifecycle = withLifecycle(handleGenerateGated, {
  storageKey: LAST_GEN_KEY,
  paramsFrom: (msg) => ({
    subreddit: msg?.subreddit || "",
    mode:      msg?.mode || "",
    personaId: msg?.personaId || "",
  }),
  payloadFrom: (res) => ({ results: res?.results || [] }),
  notifyDone: (res, p) => res.results?.length
    ? { title: "Reply ready", message: `Generated ${res.results.length} option${res.results.length === 1 ? "" : "s"} for ${subLabel(p)} — open the popup.` }
    : null,
  notifyError: (res, p) => ({ title: "Generate failed", message: `${subLabel(p)}: ${String(res.error).slice(0, 120)}` }),
}, notifyIfPopupClosed);

const handlePostIdeasWithLifecycle = withLifecycle(handlePostIdeas, {
  storageKey: LAST_IDEAS_KEY,
  paramsFrom: (msg) => ({ subreddit: msg?.subreddit || "" }),
  payloadFrom: (res) => ({ ideas: res?.ideas || [] }),
  notifyDone: (res, p) => res?.ideas?.length
    ? { title: "Post ideas ready", message: `${res.ideas.length} ideas for ${subLabel(p)} — open the popup.` }
    : null,
  notifyError: (res, p) => ({ title: "Idea fetch failed", message: `${subLabel(p)}: ${String(res.error).slice(0, 120)}` }),
}, notifyIfPopupClosed);

const handleMemoryStudySubWithLifecycle = withLifecycle(handleMemoryStudySub, {
  storageKey: LAST_STUDY_KEY,
  // Keyed by sub — multiple subs can have independent in-flight study
  // records (one per sub) without overwriting each other.
  keyFrom:    (msg) => (msg?.sub || "").replace(/^r\//, "").toLowerCase(),
  paramsFrom: (msg) => ({ sub: (msg?.sub || "").replace(/^r\//, "").toLowerCase() }),
  notifyDone: (res, p) => ({ title: "Memory updated", message: `r/${p.sub} studied — open the popup to see the patterns.` }),
  notifyError: (res, p) => ({ title: "Memory update failed", message: `r/${p.sub}: ${String(res?.error || "").slice(0, 120)}` }),
}, notifyIfPopupClosed);

// Quick-generate persona — combines the suggester call with a server-side
// save into chrome.storage.local.personas so popup-close mid-flight doesn't
// lose the work. Popup just reads kf_lastPersonas on open + renders.
async function handlePersonasQuickGenerate(msg) {
  const sub = String(msg?.currentSub || "").replace(/^r\//, "").toLowerCase();
  if (!sub) return { ok: false, error: "No subreddit." };

  const res = await handlePersonasSuggestFromMemory({ currentSub: sub });
  if (!res?.ok || !Array.isArray(res.personas) || res.personas.length === 0) {
    return { ok: false, error: res?.error || "Suggester returned no personas." };
  }

  // New-shape persona — name + sub + verbatim samples. The legacy fields
  // (description / age / interests / quirks / voice / styles) are gone
  // because the prompt builder no longer consumes them and the suggester
  // no longer produces them.
  const existing = await loadPersonas();
  const minted = res.personas.map((p) => ({
    id: Date.now().toString() + Math.random().toString(36).slice(2, 6),
    name: p.name,
    sub: p.sub || sub,
    samples: Array.isArray(p.samples) ? p.samples : [],
    createdAt: Date.now(),
  }));
  await savePersonas([...existing, ...minted]);

  return { ok: true, personas: minted, sub };
}

const handlePersonasQuickGenerateWithLifecycle = withLifecycle(handlePersonasQuickGenerate, {
  storageKey: LAST_PERSONAS_KEY,
  paramsFrom: (msg) => ({ subreddit: msg?.currentSub || "" }),
  payloadFrom: (res) => ({ personas: res?.personas || [] }),
  notifyDone: (res, p) => res?.personas?.length
    ? { title: "Personas ready", message: `Saved ${res.personas.length} for ${subLabel(p)} — open the popup.` }
    : null,
  notifyError: (res, p) => ({ title: "Persona generation failed", message: `${subLabel(p)}: ${String(res?.error || "").slice(0, 120)}` }),
}, notifyIfPopupClosed);

// ===== Message Dispatcher (Step 1) =====
// ===== Webmatrices auth message handlers =====
// Popup uses { type: "AUTH_CHECK" } to ask "am I logged in + paid?",
// and { type: "OPEN_LOGIN" } / { type: "OPEN_CHECKOUT" } to open the
// respective webmatrices.com pages. Cookie-based session; the actual
// state lives on the server. No local caching — every popup open
// hits /api/extension/validate live (zero-cache by design).
const handleAuthCheck     = () => wmAuth.checkAuth();
const handleAuthRevalidate = () => wmAuth.checkAuth();
function handleOpenLogin()    { wmAuth.openLoginPage();    return { ok: true }; }
function handleOpenCheckout() { wmAuth.openCheckoutPage(); return { ok: true }; }

// Warm the auth state on extension install so the very first popup open
// doesn't pay the network roundtrip in the loading-state window.
chrome.runtime.onInstalled?.addListener(() => {
  wmAuth.checkAuth().catch(() => { /* harmless */ });
});

const MESSAGE_HANDLERS = {
  AUTH_CHECK: handleAuthCheck,
  AUTH_REVALIDATE: handleAuthRevalidate,
  OPEN_LOGIN: handleOpenLogin,
  OPEN_CHECKOUT: handleOpenCheckout,
  generate: handleGenerateWithLifecycle,
  getSubredditRules: handleGetSubredditRules,
  submitRedditPost: handleSubmitRedditPost,
  fillCurrentSubmit: handleFillCurrentSubmit,
  memoryTouchThread: handleMemoryTouchThread,
  memoryMarkFilled: handleMemoryMarkFilled,
  memoryConfirmSubmitted: handleMemoryConfirmSubmitted,
  redditSubmitClicked: handleRedditSubmitClicked,
  memoryGetThread: handleMemoryGetThread,
  memoryGetPrefs: handleMemoryGetPrefs,
  memorySetPrefs: handleMemorySetPrefs,
  memoryGetSubProfile: handleMemoryGetSubProfile,
  memoryListSubProfiles: handleMemoryListSubProfiles,
  memoryDistillSub: handleMemoryStudySubWithLifecycle,
  memoryUpdateProfileItem: handleMemoryUpdateProfileItem,
  memoryClearSub: handleMemoryClearSub,
  memoryResetAll: handleMemoryResetAll,
  aiGetProviders: handleAiGetProviders,
  aiSaveProvider: handleAiSaveProvider,
  aiRemoveProvider: handleAiRemoveProvider,
  aiSetActive: handleAiSetActive,
  aiTestProvider: handleAiTestProvider,
  aiGetCatalog: handleAiGetCatalog,
  projectImportFromUrl: handleProjectImportFromUrl,
  personasSuggestFromMemory: handlePersonasSuggestFromMemory,
  postIdeas: handlePostIdeasWithLifecycle,
  personasQuickGenerate: handlePersonasQuickGenerateWithLifecycle,
};


/** Fetch a project's landing page, extract readable text, and ask the
 *  active LLM to infer { name, pitch, audience, doList[], dontList[] }
 *  for the Promote-my-thing project profile. Returns the parsed object
 *  so the popup can auto-fill the form. */
async function handleProjectImportFromUrl({ url }) {
  if (!url || !/^https?:\/\//.test(url)) {
    return { ok: false, error: "Provide a full URL (https://…)" };
  }
  if (!(await pickProviderForTask("generate"))) {
    return { ok: false, error: "Add an AI provider first." };
  }

  let html = "";
  try {
    const res = await fetch(url, { credentials: "omit" });
    if (!res.ok) return { ok: false, error: "HTTP " + res.status + " fetching " + url };
    html = await res.text();
  } catch (e) {
    return { ok: false, error: "Fetch failed: " + (e?.message || e) };
  }

  // Cheap text extraction — strip script/style, then tags, then whitespace.
  const title = (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || "").trim();
  const metaDesc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
                   html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] || "").trim();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 6000);

  const prompt = [
    `You're helping a user fill out a "promote my project" profile by reading their landing page.`,
    ``,
    `URL: ${url}`,
    `Page title: ${title || "(none)"}`,
    `Meta description: ${metaDesc || "(none)"}`,
    `Page text (truncated):`,
    `"""`,
    text,
    `"""`,
    ``,
    `Output a JSON object with EXACTLY these keys:`,
    `{`,
    `  "name": string,            // the product/project name`,
    `  "pitch": string,           // one sentence, max 140 chars, the value prop`,
    `  "audience": string,        // who it's for, e.g. "indie hackers, solo founders"`,
    `  "doList": string[],        // 3-5 short directives the user should ALWAYS include in promotional content (e.g. "mention the free tier")`,
    `  "dontList": string[]       // 3-5 short anti-directives (e.g. "don't compare to competitors by name")`,
    `}`,
    ``,
    `Rules:`,
    `- Be specific. Concrete > vague.`,
    `- doList/dontList items must be 1 short imperative line each.`,
    `- If you can't infer something, return an empty string or [] — don't make things up.`,
    `- OUTPUT ONLY the JSON. No prose, no markdown fences.`,
  ].join("\n");

  let raw;
  try {
    raw = await llmCall(prompt);
  } catch (e) {
    return { ok: false, error: "LLM call failed: " + (e?.message || e) };
  }

  const parsed = parseDistillationJson(raw); // reuse the JSON-from-prose parser
  if (!parsed) return { ok: false, error: "Couldn't parse LLM response." };

  return {
    ok: true,
    project: {
      name: String(parsed.name || "").slice(0, 120),
      pitch: String(parsed.pitch || "").slice(0, 240),
      audience: String(parsed.audience || "").slice(0, 160),
      doList: Array.isArray(parsed.doList) ? parsed.doList.map((s) => String(s).slice(0, 160)).slice(0, 6) : [],
      dontList: Array.isArray(parsed.dontList) ? parsed.dontList.map((s) => String(s).slice(0, 160)).slice(0, 6) : [],
    }
  };
}

async function handleAiGetProviders() {
  const cfg = await getAiProviders();
  // Send only what the UI needs — no raw key beyond a length hint.
  const safe = Object.fromEntries(
    Object.entries(cfg.providers).map(([id, e]) => [id, {
      hasKey: !!e.key,
      keyTail: e.key ? "…" + e.key.slice(-4) : "",
      model: e.model,
      url: e.url || "",
      addedAt: e.addedAt
    }])
  );
  return { active: cfg.active || "", providers: safe };
}

async function handleAiGetCatalog() {
  return { catalog: providerCatalog() };
}

async function handleAiSaveProvider({ id, key, model, url }) {
  try {
    const next = await saveProvider({ id, key, model, url });
    return { ok: true, active: next.active };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

async function handleAiRemoveProvider({ id }) {
  try {
    const next = await removeProvider(id);
    return { ok: true, active: next.active };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

async function handleAiSetActive({ id }) {
  try {
    await setActiveProvider(id);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/** Optional ping for the Settings UI to show connection status. Uses a
 *  trivial 1-token request — minimal cost, surfaces auth errors fast. */
async function handleAiTestProvider({ id }) {
  const cfg = await getAiProviders();
  const entry = cfg.providers[id];
  const def = PROVIDERS[id];
  if (!entry || !def) return { ok: false, error: "Provider not saved" };
  const t0 = Date.now();
  try {
    const args = {
      key: entry.key,
      model: entry.model || def.defaultModel,
      prompt: "ping"
    };
    if (def.shape === "gemini") {
      await callGemini({ ...args, baseUrl: def.url });
    } else {
      await callOpenAILike({ ...args, url: id === "custom" ? entry.url : def.url });
    }
    return { ok: true, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), latencyMs: Date.now() - t0 };
  }
}

// (Memory message handlers, outcomes sampling, and thread interaction
//  schema all live in modules/memory.js. Sub-driven profile studies
//  live in modules/sub-study.js, triggered from modules/sub-tracker.js.)

/** Content-script submit watcher fires this when the user clicks Reddit's
 *  own reply/post button within ~30s of a fill. Pure delegation to
 *  handleMemoryConfirmSubmitted — kept tiny so Track A's memory layer
 *  stays the single source of truth for what "submitted" means. */
async function handleRedditSubmitClicked({ threadId, url }) {
  if (!threadId) return { ok: false };
  return handleMemoryConfirmSubmitted({ threadId, postUrl: url });
}

/**
 * Fill the title + body on a tab that's ALREADY on a Reddit submit page.
 * Same path the onUpdated listener uses (stash pending paste, inject the
 * paste script), but triggered explicitly from the popup so we don't have
 * to navigate / re-load the tab.
 *
 * Used when the user clicks "Post to Reddit" while their active tab is
 * already `/r/<sub>/submit` — much faster than opening a duplicate tab.
 */
async function handleFillCurrentSubmit({ tabId, payload }) {
  if (!tabId || !payload) return { success: false, error: "missing tab or payload" };
  const store = chrome.storage.session || chrome.storage.local;
  try {
    await store.set({
      [PENDING_PASTE_KEY]: { ...payload, ts: Date.now() }
    });
    await injectPasteScript(tabId);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message || "fill failed" };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[msg.type];
  if (!handler) return;
  Promise.resolve()
    .then(() => handler(msg))
    .then(
      (result) => sendResponse(result),
      (err) => {
        console.error("[handler] " + msg.type + " threw:", err);
        sendResponse({ ok: false, error: String(err?.message || err || "handler threw") });
      }
    );
  return true; // keep channel open for async response
});

// (fetchHotPosts, formatHotPostsBlock, handleGetSubredditRules, plus
//  PROMO_REGEX, looksLikePromotion, and the cache
//  TTL / heuristic constants — all live in modules/reddit.js)

// (Memory storage constants, prefs, episodic + thread + subprofile
//  helpers, distillation, and prompt-block builders all live in
//  modules/memory.js)








// Sub-profile studies fire on demand via the sub-tracker tab listener;
// no global "every 24h" sweep exists by design.
chrome.runtime.onInstalled?.addListener(() => {
  installSubTracker();
});
chrome.runtime.onStartup?.addListener(() => {
  installSubTracker();
});
installSubTracker();

/** Popup-side "Update now" → runs the sub-study pipeline for one sub.
 *  Thin wrapper so the existing `memoryDistillSub` message type keeps
 *  working without the popup needing to know about the rename. Returns
 *  studySub's verdict verbatim so failures surface as real toasts in
 *  the popup instead of silent "Updated" success. */
async function handleMemoryStudySub({ sub }) {
  try {
    return await studySub(sub);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ===== Submit a Reddit post via API =====
//
// Posts directly to https://www.reddit.com/api/submit using the user's
// existing session cookies. No OAuth flow, no DOM scripting. Two steps:
//
//   1. GET /api/me.json → grab modhash (Reddit's CSRF token for cookie
//      auth). If this returns no modhash, the user isn't logged in.
//   2. POST /api/submit with kind=self (text post) or kind=link, including
//      the modhash and api_type=json to get a structured response.
//
// On success the response carries the new post's URL; popup displays it
// inline so the user can open it (or not) without losing popup state.
//
// All response shapes we handle:
//   { json: { errors: [], data: { url, name, id, drafts_count } } }   // success
//   { json: { errors: [[ "SUBREDDIT_NOEXIST", "msg", "sr" ], ...] } } // validation
//   401 / { error: "..." } / network failure                          // hard fail

async function handleSubmitRedditPost({ subreddit, title, body, kind }) {
  if (!subreddit || !title) {
    return { success: false, error: "Subreddit and title are required." };
  }
  const sub = String(subreddit).replace(/^r\//, "");
  const postKind = kind === "link" ? "link" : "self";

  try {
    // ---- 1. Modhash --------------------------------------------------------
    const meRes = await fetch("https://www.reddit.com/api/me.json", {
      method: "GET",
      credentials: "include",
      headers: { "Accept": "application/json" }
    });
    if (!meRes.ok) {
      return {
        success: false,
        error: meRes.status === 401
          ? "You're not signed into reddit.com. Sign in and try again."
          : `Reddit auth check failed (HTTP ${meRes.status}).`,
        needsLogin: meRes.status === 401
      };
    }
    const me = await meRes.json();
    const modhash = me?.data?.modhash;
    if (!modhash) {
      return {
        success: false,
        error: "Not signed into Reddit. Open reddit.com, sign in, and retry.",
        needsLogin: true
      };
    }

    // ---- 2. Submit ---------------------------------------------------------
    const form = new URLSearchParams();
    form.set("api_type", "json");
    form.set("kind", postKind);
    form.set("sr", sub);
    form.set("title", title.slice(0, 300));
    if (postKind === "self") {
      form.set("text", body || "");
    } else {
      form.set("url", body || "");
    }
    form.set("resubmit", "true");
    form.set("sendreplies", "true");
    form.set("validate_on_submit", "true");

    const submitRes = await fetch("https://www.reddit.com/api/submit", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Modhash": modhash,
        "Accept": "application/json"
      },
      body: form.toString()
    });

    const submitJson = await submitRes.json().catch(() => ({}));
    const errors = submitJson?.json?.errors || [];
    if (errors.length > 0) {
      // Reddit returns errors as [[CODE, message, field], ...]; surface the
      // first one verbatim — the message is usually user-readable.
      const [code, message] = errors[0];
      return {
        success: false,
        error: `Reddit: ${message || code}`,
        code
      };
    }

    const data = submitJson?.json?.data;
    if (!data?.url) {
      return {
        success: false,
        error: "Reddit didn't return a post URL — submission may have been silently filtered."
      };
    }

    return {
      success: true,
      url: data.url,
      id: data.id,
      name: data.name
    };
  } catch (err) {
    return { success: false, error: err.message || "Network error reaching Reddit." };
  }
}

// ===== Auto-paste on Reddit submit pages =====
//
// When the popup hands off to a submit page (window-close kills any in-popup
// JS), the popup writes a pending-paste record to chrome.storage.session:
//   { kf_pending_paste: { type: 'title'|'post', title?, body?, ts } }
//
// We listen for any tab finishing navigation to reddit.com/r/<sub>/submit*
// and inject a script into that tab that:
//   1. Reads the pending paste record
//   2. Locates the title field + body editor across old/new Reddit DOMs
//   3. Sets values and dispatches input/change so Reddit's controlled
//      components pick them up
//   4. Clears the pending record so it doesn't replay on a refresh
//
// 5-minute freshness window: a stale record from an aborted previous flow
// won't paste into an unrelated submit page.

const PENDING_PASTE_KEY = "kf_pending_paste";
const PENDING_TTL_MS = 5 * 60 * 1000;
const SUBMIT_URL_RE = /^https:\/\/(www|old|new|sh)\.reddit\.com\/r\/[^/]+\/submit/i;

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  if (!tab.url || !SUBMIT_URL_RE.test(tab.url)) return;
  injectPasteScript(tabId).catch((err) => console.warn("paste inject failed:", err));
});

// ===== New-post submit-confirmation via URL transition (Track B B4) =====
//
// When the user successfully submits a NEW post (full post via the submit
// page), Reddit redirects the tab from
//   /r/<sub>/submit/...   →   /r/<sub>/comments/<id>/<slug>/...
//
// That redirect is the single most reliable cross-skin signal that the
// post actually went through (comment-style submits stay on the same URL,
// so they're handled by the content-script click watcher instead).
//
// We track `tabId → previousUrl` in memory. On every URL change we test
// whether the OLD url was a submit page and the NEW url is a comments
// page in the same subreddit. If so, we extract the post id and call
// handleMemoryConfirmSubmitted directly so the thread record gets
// `submittedAt` + `postUrl` even though the comments page just loaded
// fresh (the content script has never seen it before, so it can't fire
// memoryMarkFilled / redditSubmitClicked for this thread).

const COMMENTS_URL_RE = /^https:\/\/(?:www|old|new|sh)\.reddit\.com\/r\/([^/]+)\/comments\/([a-z0-9]+)/i;
const kfTabUrlMap = new Map(); // tabId -> last-seen URL

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Only react when the URL actually changed (status updates fire too).
  const newUrl = changeInfo.url || (changeInfo.status === "complete" ? tab.url : null);
  if (!newUrl) return;

  const prevUrl = kfTabUrlMap.get(tabId) || "";
  kfTabUrlMap.set(tabId, newUrl);

  // submit → comments transition is the signal.
  if (!SUBMIT_URL_RE.test(prevUrl)) return;
  const m = newUrl.match(COMMENTS_URL_RE);
  if (!m) return;

  const postId = m[2];
  const threadId = "t3_" + postId;
  handleMemoryConfirmSubmitted({ threadId, postUrl: newUrl })
    .catch((err) => console.warn("[karmafarm] confirm-submit-from-url failed:", err));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  kfTabUrlMap.delete(tabId);
});

async function injectPasteScript(tabId) {
  const store = chrome.storage.session || chrome.storage.local;
  const got = await store.get(PENDING_PASTE_KEY);
  const pending = got[PENDING_PASTE_KEY];
  console.log("[karmafarm] submit page detected, pending:", pending);
  if (!pending || !pending.ts || Date.now() - pending.ts > PENDING_TTL_MS) {
    console.log("[karmafarm] no fresh pending paste — skipping");
    return;
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    func: pasteIntoSubmitForm,
    args: [pending],
    world: "MAIN" // run in page context so we can fire framework events
  });

  // One-shot: clear after attempting paste, regardless of success.
  try { await store.remove(PENDING_PASTE_KEY); } catch (_) { /* */ }
}

/**
 * Page-context paste routine — runs in the Reddit submit page (MAIN world).
 *
 * Confirmed Reddit DOM (May 2026):
 *   Title: <faceplate-textarea-input name="title">  ← open shadow DOM
 *            └─ shadowRoot → <textarea name="title" id="innerTextArea">
 *   Body:  <div aria-label="Post body text field"
 *               contenteditable="true"
 *               data-lexical-editor="true"
 *               name="body"
 *               role="textbox">                       ← LIGHT DOM, directly queryable
 *
 * Body strategy: synthesize a paste event with a real DataTransfer.
 * Lexical and most modern rich-text editors register a paste listener
 * that handles `text/plain` clipboard data — this is what Reddit's
 * editor honors. Fallback to execCommand('insertText') only if the
 * paste event isn't accepted.
 *
 * Logs to console at every step so the user can copy any diagnostic
 * output back to me if it still doesn't fire.
 */
function pasteIntoSubmitForm(pending) {
  console.log("[karmafarm] paste-script entered", { hasTitle: !!pending.title, hasBody: !!pending.body });

  /** Find ALL matches across light DOM + every open shadow root. */
  function deepQuery(selector) {
    const out = [];
    function walk(root) {
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll(selector).forEach((el) => out.push(el));
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) walk(el.shadowRoot);
      });
    }
    walk(document);
    return out;
  }

  function fillTitle(text) {
    // The title textarea lives inside <faceplate-textarea-input name="title">'s
    // open shadow root. deepQuery walks every shadow boundary.
    const candidates = deepQuery('textarea[name="title"]');
    const el = candidates[0];
    if (!el) return false;

    el.focus();
    const proto = Object.getPrototypeOf(el);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text); else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    console.log("[karmafarm] title filled");
    return true;
  }

  function fillBody(text) {
    // Prefer the precise label; fallback to data-lexical-editor.
    let el = document.querySelector(
      'div[aria-label="Post body text field"][contenteditable="true"]'
    );
    if (!el) {
      el = document.querySelector(
        'div[data-lexical-editor="true"][contenteditable="true"][role="textbox"]'
      );
    }
    if (!el) return false;

    // Idempotency guard — if the editor already has substantive content,
    // bail. This prevents the retry loop from inserting the body twice
    // (which it used to do when the paste-event resolved async and the
    // fallback ran before Lexical's update was visible).
    const existing = (el.textContent || "").trim();
    if (existing.length > 20) {
      return true;
    }

    el.focus();
    // Select the placeholder paragraph so paste REPLACES it.
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);

    // Convert plain text → HTML with real <p> tags so Lexical preserves
    // paragraph breaks. Single newlines become <br>. Lexical's paste
    // handler reads text/html when present (matches text/html >> text/plain
    // priority), so this is what carries the structure across.
    const escapeHtml = (s) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const html = text
      .split(/\n\s*\n/)
      .map((para) => "<p>" + escapeHtml(para).replace(/\n/g, "<br>") + "</p>")
      .join("");

    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      dt.setData("text/html", html);
      const pasteEvent = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true
      });
      el.dispatchEvent(pasteEvent);
      console.log("[karmafarm] body paste-event dispatched (with html)");
      return true; // trust Lexical to settle on its own; don't fall back.
    } catch (e) {
      console.warn("[karmafarm] paste-event failed, using execCommand:", e);
    }

    // Only reach here when the paste event itself threw (rare). execCommand
    // doesn't preserve paragraph breaks but at least gets text in.
    document.execCommand("insertText", false, text);
    console.log("[karmafarm] body filled via execCommand fallback");
    return true;
  }

  let tries = 0;
  const max = 120;
  let titleDone = !pending.title;
  let bodyDone = !pending.body;
  const interval = setInterval(() => {
    tries += 1;
    try {
      if (!titleDone) titleDone = fillTitle(pending.title);
      if (!bodyDone)  bodyDone  = fillBody(pending.body);
    } catch (e) {
      console.warn("[karmafarm] fill iteration error:", e);
    }
    if ((titleDone && bodyDone) || tries >= max) {
      clearInterval(interval);
      console.log("[karmafarm] paste finished", { tries, titleDone, bodyDone });
    }
  }, 100);
}

// ===== Storage Helpers =====
// (getSettings removed — replaced by pickProviderForTask + llmCall)
