// ===== Memory module =====
// Sub profiles (populated by modules/sub-study.js — the source of truth
// flipped from user-output distillation to subreddit-driven study),
// thread continuity for in-flight composer state, outcomes sampling for
// posted replies, and the message handlers the popup talks to.

export const THREAD_KEY = "threadMemory";
export const THREAD_CAP = 200;
export const THREAD_INTERACTION_CAP = 20;
export const SUB_PROFILES_KEY = "subProfiles";
export const MEMORY_PREFS_KEY = "memoryPrefs";

export const MEMORY_PREFS_DEFAULTS = {
  distillationModel: "",   // empty = use active provider; set to a saved provider id to override
  retainThreadDays: 180,
  showInUi: true,
};

export async function getMemoryPrefs() {
  const { [MEMORY_PREFS_KEY]: prefs = {} } = await chrome.storage.local.get(MEMORY_PREFS_KEY);
  return { ...MEMORY_PREFS_DEFAULTS, ...prefs };
}

export async function setMemoryPrefs(patch) {
  const current = await getMemoryPrefs();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [MEMORY_PREFS_KEY]: next });
  return next;
}

export async function getThreadMemory(threadId) {
  if (!threadId) return null;
  try {
    const { [THREAD_KEY]: threads = {} } = await chrome.storage.local.get(THREAD_KEY);
    return threads[threadId] || null;
  } catch (e) {
    console.warn("[memory] getThreadMemory failed:", e);
    return null;
  }
}

/**
 * Mutate a thread record via updateFn(prior) → next. Handles eviction
 * (oldest-by-lastVisitedAt) when the global cap is exceeded.
 */
export async function upsertThreadMemory(threadId, updateFn) {
  if (!threadId) return;
  try {
    const { [THREAD_KEY]: threads = {} } = await chrome.storage.local.get(THREAD_KEY);
    const next = updateFn(threads[threadId] || null);
    if (!next) return;
    threads[threadId] = next;

    const ids = Object.keys(threads);
    if (ids.length > THREAD_CAP) {
      ids.sort((a, b) =>
        (threads[a].lastVisitedAt || 0) - (threads[b].lastVisitedAt || 0)
      );
      const drop = ids.length - THREAD_CAP;
      for (let i = 0; i < drop; i++) delete threads[ids[i]];
    }
    await chrome.storage.local.set({ [THREAD_KEY]: threads });
  } catch (e) {
    console.warn("[memory] upsertThreadMemory failed:", e);
  }
}

/** Touch a thread's lastVisitedAt without recording an interaction —
 *  called when the user opens a Reddit post we've seen before. */
export async function touchThreadVisit(threadId, post) {
  await upsertThreadMemory(threadId, (prior) => {
    const now = Date.now();
    if (prior) return { ...prior, lastVisitedAt: now };
    if (!post) return null;
    return {
      post,
      firstSeenAt: now,
      lastVisitedAt: now,
      interactions: []
    };
  });
}

/** Append a user interaction (reply generated / posted) to a thread. */
export async function appendThreadInteraction(threadId, post, interaction) {
  await upsertThreadMemory(threadId, (prior) => {
    const now = Date.now();
    const base = prior || {
      post,
      firstSeenAt: now,
      lastVisitedAt: now,
      interactions: []
    };
    const interactions = (base.interactions || []).concat([interaction]);
    if (interactions.length > THREAD_INTERACTION_CAP) {
      interactions.splice(0, interactions.length - THREAD_INTERACTION_CAP);
    }
    return { ...base, lastVisitedAt: now, interactions };
  });
}

// ===== SubProfile storage =====

export function emptyProfile(sub) {
  return {
    sub,
    updatedAt: 0,
    studyingAt: 0,
    lastStudiedAt: 0,
    studiedPostCount: 0,
    writingStyle: {
      tone: [],
      voice: "",
      lengthRange: { post: [120, 400], comment: [1, 4] },
      formality: "medium"
    },
    // Legacy mode-agnostic buckets — kept so older profiles + downstream
    // consumers that haven't been updated keep working. New distillation
    // output writes into the mode-split buckets below.
    whatWorks: [],
    whatFails: [],
    whatWorksForPosts: [],
    whatFailsForPosts: [],
    whatWorksForComments: [],
    whatFailsForComments: [],
    openerPatterns: [],
    viralFormulas: [],
    bannedPhrases: [],
    communityTaboos: []
  };
}

export async function getSubProfile(sub) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return null;
  const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  return profiles[key] || null;
}

export async function saveSubProfile(profile) {
  const key = (profile.sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return;
  const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  profiles[key] = { ...profile, sub: key };
  await chrome.storage.local.set({ [SUB_PROFILES_KEY]: profiles });
}

/** Merge fresh distillation output into prior profile. Pinned items
 *  are preserved verbatim; non-pinned items decay slowly when missing
 *  from fresh data; each list capped at 10 dropping lowest confidence. */
export function mergeProfiles(prior, fresh, sub) {
  const base = prior || emptyProfile(sub);
  const out = { ...base, sub: (sub || base.sub || "").toLowerCase() };

  // LLM's self-declared confidence on this distillation. "low" means the
  // sub was thin — UI may want to badge it. Default to "medium" so older
  // profiles still render.
  if (fresh.confidence && /^(low|medium|high)$/i.test(String(fresh.confidence))) {
    out.confidence = String(fresh.confidence).toLowerCase();
  } else if (!out.confidence) {
    out.confidence = base.confidence || "medium";
  }

  if (fresh.writingStyle && typeof fresh.writingStyle === "object") {
    out.writingStyle = { ...base.writingStyle, ...fresh.writingStyle };
    if (fresh.writingStyle.lengthRange) {
      out.writingStyle.lengthRange = {
        ...base.writingStyle.lengthRange,
        ...fresh.writingStyle.lengthRange
      };
    }
    // Clamp length ranges to sane bounds — distillation has produced
    // values like [1, 80] sentences in the past. Comments are always
    // short on Reddit; posts have a wider but still bounded range.
    const lr = out.writingStyle.lengthRange;
    if (lr) {
      if (Array.isArray(lr.comment) && lr.comment.length === 2) {
        lr.comment = [Math.max(1, lr.comment[0] | 0), Math.min(6, Math.max(1, lr.comment[1] | 0))];
      }
      if (Array.isArray(lr.post) && lr.post.length === 2) {
        lr.post = [Math.max(30, lr.post[0] | 0), Math.min(800, Math.max(60, lr.post[1] | 0))];
      }
    }
    // Restrict tone field to register-descriptor words. Reject:
    //   - multi-word entries (>2 words)
    //   - content-category words that describe TOPIC not REGISTER
    //     ("problem-focused", "debugging journey", "seeking feedback",
    //     "relatable", "pain point", "informative" etc — these are
    //     LLM-fabrication patterns that leak when the sub is thin)
    if (Array.isArray(out.writingStyle.tone)) {
      out.writingStyle.tone = out.writingStyle.tone
        .map((t) => String(t || "").trim())
        .filter((t) => t.length > 0 && t.split(/\s+/).length <= 2)
        .filter((t) => !isContentCategoryTone(t))
        .slice(0, 4);
    }
  }

  // Merge both legacy mode-agnostic buckets (whatWorks/whatFails) and the
  // new mode-split buckets. Same pinned/decay/dedup logic applied to all.
  const patternCats = [
    "whatWorks",
    "whatFails",
    "whatWorksForPosts",
    "whatFailsForPosts",
    "whatWorksForComments",
    "whatFailsForComments",
  ];
  for (const cat of patternCats) {
    const priorList = Array.isArray(base[cat]) ? base[cat] : [];
    const freshList = Array.isArray(fresh[cat]) ? fresh[cat] : [];
    const pinned = priorList.filter((it) => it && it.pinned);
    const freshPatterns = new Set(freshList.map((it) => normPattern(it.pattern)));
    const merged = [...pinned];
    for (const it of freshList) {
      if (!it || !it.pattern) continue;
      if (pinned.some((p) => normPattern(p.pattern) === normPattern(it.pattern))) continue;
      merged.push({ pattern: String(it.pattern).slice(0, 240), confidence: clamp01(it.confidence) });
    }
    // Decay prior items not in fresh; drop pattern dupes.
    for (const it of priorList) {
      if (!it || it.pinned) continue;
      if (freshPatterns.has(normPattern(it.pattern))) continue;
      if (merged.some((m) => normPattern(m.pattern) === normPattern(it.pattern))) continue;
      const decayed = Math.max(0, (typeof it.confidence === "number" ? it.confidence : 0.5) - 0.1);
      if (decayed > 0.15) merged.push({ pattern: it.pattern, confidence: decayed });
    }
    merged.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
    out[cat] = merged.slice(0, 10);
  }

  // Openers get an extra filter: reject generic greetings ("Hi", "Hello",
  // "Hey", "Hey there", "Hi everyone") — those are LLM-fabricated defaults
  // when the sample is too thin, not real Reddit voice. The prompt asks
  // the LLM to drop them but we double-check post-parse.
  const filteredFreshOpeners = (Array.isArray(fresh.openerPatterns) ? fresh.openerPatterns : [])
    .filter((s) => !isGenericGreeting(s));
  out.openerPatterns = mergeStringList(base.openerPatterns, filteredFreshOpeners);

  for (const cat of ["bannedPhrases", "communityTaboos"]) {
    out[cat] = mergeStringList(base[cat], fresh[cat]);
  }

  // viralFormulas: { name, structure } objects
  const priorVF = Array.isArray(base.viralFormulas) ? base.viralFormulas : [];
  const freshVF = Array.isArray(fresh.viralFormulas) ? fresh.viralFormulas : [];
  const seenVF = new Set();
  const mergedVF = [];
  for (const it of [...freshVF, ...priorVF]) {
    if (!it || !it.name) continue;
    const k = normPattern(it.name);
    if (seenVF.has(k)) continue;
    seenVF.add(k);
    mergedVF.push({ name: String(it.name).slice(0, 80), structure: String(it.structure || "").slice(0, 240) });
  }
  out.viralFormulas = mergedVF.slice(0, 10);

  return out;
}

export function mergeStringList(priorList, freshList) {
  const prior = Array.isArray(priorList) ? priorList : [];
  const fresh = Array.isArray(freshList) ? freshList : [];
  const seen = new Set();
  const out = [];
  for (const s of [...fresh, ...prior]) {
    if (!s) continue;
    const v = String(s).slice(0, 160);
    const k = normPattern(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out.slice(0, 10);
}

export function normPattern(s) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Banlist of "tone" entries that are actually content-category leaks.
// Anything matching here gets stripped from writingStyle.tone[] post-parse.
// Match logic: substring match against the lowercased entry — catches
// "Problem-focused", "Debugging Journey", "seeking-feedback", etc.
const CONTENT_CATEGORY_TONE_BANLIST = [
  "problem", "debugging", "journey", "seeking", "feedback", "relatable",
  "concrete", "pain", "informative", "educational", "showcase", "venting",
  "focused", "data-driven", "data driven",
];

export function isContentCategoryTone(t) {
  const s = String(t || "").toLowerCase();
  if (!s) return true;
  return CONTENT_CATEGORY_TONE_BANLIST.some((w) => s.includes(w));
}

// Reject generic greetings as openers — LLM defaults when data is thin.
const GENERIC_GREETING_RE = /^(hi|hello|hey|hi there|hey there|hi everyone|hello everyone|hey y'?all|greetings)\b/i;

export function isGenericGreeting(s) {
  const v = String(s || "").trim();
  if (!v) return true;
  if (v.length < 4) return true;  // "ok", "hi" etc
  return GENERIC_GREETING_RE.test(v);
}

export function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

export function parseDistillationJson(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  // Strip markdown fences if the LLM wrapped despite instructions.
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  // Find first { and last } in case the model added prose.
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) return null;
  const slice = s.slice(first, last + 1);
  try { return JSON.parse(slice); }
  catch { return null; }
}

/** Format a SUB MEMORY block for prompt injection, or "" if the
 *  profile carries nothing useful yet.
 *
 *  When `mode` is passed ("post" | "comment"), only the matching
 *  mode-split whatWorks/whatFails are shown (merged with the legacy
 *  mode-agnostic arrays for back-compat). When `mode` is omitted, all
 *  four split buckets are shown labeled. */
/** Compact sub-memory block — distilled patterns for this sub, mode-aware.
 *  Stripped down from the older 7-section dump (whatFails, viralFormulas,
 *  banned, taboos, all 3 work buckets) which cost ~200 tokens per gen and
 *  duplicated info the viral-context block already conveyed.
 *
 *  New shape (~60-80 tokens):
 *    Tone · voice
 *    Length range for the active mode
 *    Top 3 "what works" patterns (mode-specific when known)
 *    Top 3 openers
 *
 *  Intentional omissions:
 *  - whatFails: negative instructions clutter prompts; the LLM treats them
 *    as ideas to consider rather than avoid.
 *  - viralFormulas: viral-context block already shows real titles working now.
 *  - Per-sub bannedPhrases: universal anti-AI block covers this.
 *  - Community taboos: kept only if non-empty AND short (rare). */
export function formatSubMemoryBlock(sub, profile, mode) {
  if (!profile) return "";
  const ws = profile.writingStyle || {};
  const m = (mode || "").toLowerCase();

  // Pick the right "what works" bucket for this mode. Falls back to the
  // mode-agnostic legacy bucket when no mode-specific items exist.
  const pickWorks = () => {
    const byMode = m === "post" || m === "fullpost" || m === "titles"
      ? profile.whatWorksForPosts
      : m === "comment"
        ? profile.whatWorksForComments
        : null;
    const primary = Array.isArray(byMode) ? byMode : [];
    const legacy = Array.isArray(profile.whatWorks) ? profile.whatWorks : [];
    const seen = new Set();
    const out = [];
    for (const it of [...primary, ...legacy]) {
      const p = String(it?.pattern || "").trim();
      if (!p || seen.has(p.toLowerCase())) continue;
      seen.add(p.toLowerCase());
      out.push(p);
      if (out.length >= 3) break;
    }
    return out;
  };

  const works = pickWorks();
  const openers = (profile.openerPatterns || []).filter(Boolean).slice(0, 3);
  const toneStr = Array.isArray(ws.tone) && ws.tone.length ? ws.tone.slice(0, 3).join(", ") : "";
  const lengthBit = (() => {
    if (!ws.lengthRange) return "";
    if (m === "comment" && Array.isArray(ws.lengthRange.comment) && ws.lengthRange.comment.length === 2) {
      return `${ws.lengthRange.comment[0]}-${ws.lengthRange.comment[1]} sentences`;
    }
    if ((m === "post" || m === "fullpost" || m === "titles") && Array.isArray(ws.lengthRange.post) && ws.lengthRange.post.length === 2) {
      return `${ws.lengthRange.post[0]}-${ws.lengthRange.post[1]} words`;
    }
    return "";
  })();

  // Hard fail when there's literally nothing — no content, no metadata.
  const hasContent = toneStr || ws.voice || lengthBit || works.length || openers.length;
  if (!hasContent) return "";

  const lines = [`=== r/${sub} MEMORY (studied ${profile.studiedPostCount || 0} posts) ===`];
  if (toneStr || ws.voice) {
    const parts = [];
    if (toneStr) parts.push(toneStr);
    if (ws.voice) parts.push(ws.voice);
    lines.push(`Voice: ${parts.join(" · ")}`);
  }
  if (lengthBit) lines.push(`Length: ${lengthBit}`);
  if (works.length) lines.push(`Works: ${works.join(" · ")}`);
  if (openers.length) lines.push(`Openers: ${openers.join(", ")}`);
  lines.push("=== END ===");
  return lines.join("\n");
}

/** Format the THREAD CONTINUITY block from a stored thread record,
 *  or "" when there's no prior interaction worth showing. */
export function formatThreadMemoryBlock(thread) {
  if (!thread || !Array.isArray(thread.interactions) || thread.interactions.length === 0) return "";
  const post = thread.post || {};
  const lines = [
    "=== THREAD CONTINUITY (this thread, your prior turns) ===",
  ];
  if (post.title) lines.push(`Post: "${String(post.title).slice(0, 200)}"`);
  lines.push("Your prior replies in this thread:");
  const recent = thread.interactions.slice(-5);
  recent.forEach((it, i) => {
    const tag = it.submittedAt ? "(submitted)" : "(filled)";
    const body = String(it.userGenerated || "").replace(/\s+/g, " ").slice(0, 220);
    lines.push(`  ${i + 1}. ${tag} ${body}`);
  });
  lines.push("DO NOT repeat what you've already said. Build, don't echo.");
  lines.push("=== END THREAD CONTINUITY ===");
  return lines.join("\n");
}

// ===== Message handlers =====

export async function handleMemoryGetPrefs() {
  return { prefs: await getMemoryPrefs() };
}

export async function handleMemorySetPrefs({ patch }) {
  const next = await setMemoryPrefs(patch || {});
  return { prefs: next };
}

export async function handleMemoryGetSubProfile({ sub }) {
  return { profile: await getSubProfile(sub) };
}

export async function handleMemoryListSubProfiles() {
  const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  return { profiles };
}

/** Edit a single item in a profile list (pin/unpin/edit/delete). */
export async function handleMemoryUpdateProfileItem({ sub, category, index, op, value }) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  const profile = await getSubProfile(key);
  if (!profile || !Array.isArray(profile[category])) return { ok: false, error: "not-found" };
  const list = profile[category];
  if (index < 0 || index >= list.length) return { ok: false, error: "bad-index" };

  if (op === "delete") {
    list.splice(index, 1);
  } else if (op === "pin") {
    if (typeof list[index] === "object") list[index].pinned = true;
  } else if (op === "unpin") {
    if (typeof list[index] === "object") list[index].pinned = false;
  } else if (op === "edit") {
    if (typeof list[index] === "object") {
      list[index].pattern = String(value || "").slice(0, 240);
    } else {
      list[index] = String(value || "").slice(0, 160);
    }
  } else {
    return { ok: false, error: "unknown-op" };
  }
  profile.updatedAt = Date.now();
  await saveSubProfile(profile);
  return { ok: true, profile };
}

export async function handleMemoryClearSub({ sub }) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return { ok: false };
  const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  delete profiles[key];
  await chrome.storage.local.set({ [SUB_PROFILES_KEY]: profiles });
  return { ok: true };
}

export async function handleMemoryResetAll() {
  await chrome.storage.local.set({
    [SUB_PROFILES_KEY]: {},
    [THREAD_KEY]: {},
  });
  return { ok: true };
}

/** Popup tells us "the user just opened this Reddit thread". Touches
 *  the thread's lastVisitedAt without recording a new interaction. */
export async function handleMemoryTouchThread({ threadId, post }) {
  await touchThreadVisit(threadId, post);
  return { ok: true };
}

/* ===== Thread interaction schema =====
 *
 * threadMemory[threadId].interactions[i] = {
 *   commentId: string | null,
 *   parentChain: string[],
 *   userGenerated: string,   // the text we filled into Reddit's box
 *   filledAt: number,        // ts when popup successfully injected
 *   submittedAt?: number,    // ts when content script detected Reddit's
 *                            //   own submit button click
 *   postUrl?: string,        // resolved Reddit URL (set for new posts
 *                            //   via tabs.onUpdated redirect)
 * }
 *
 * Lifecycle: filled → submitted (optional). Drives the "↩ N prior
 * replies in this thread" popup badge only — no outcome sampling.
 * Capped at THREAD_CAP threads (oldest by lastVisitedAt evicted first).
 * ============================================================ */

/** Popup tells us "the user clicked Reply/Post in the result card and we
 *  successfully injected the text into Reddit's compose form." That's
 *  FILL — the user hasn't necessarily pressed Reddit's own submit yet. */
export async function handleMemoryMarkFilled({ threadId, post, url, userGenerated }) {
  if (!threadId) return { ok: false };
  await upsertThreadMemory(threadId, (prior) => {
    const now = Date.now();
    const base = prior || {
      post: post || { url: "", title: "", sub: "", author: "" },
      firstSeenAt: now,
      lastVisitedAt: now,
      interactions: []
    };
    const interactions = base.interactions || [];
    interactions.push({
      commentId: null,
      parentChain: [],
      userGenerated: String(userGenerated || "").slice(0, 800),
      filledAt: now,
      postUrl: url || "",
    });
    return { ...base, lastVisitedAt: now, interactions };
  });
  return { ok: true };
}

/** Content script / tabs.onUpdated tells us "Reddit's own submit button
 *  was clicked after our fill" (comment) or "submit page redirected to
 *  /comments/<id>" (post). Stamps submittedAt on the latest filled record
 *  for this thread, optionally setting postUrl when supplied.
 *
 *  Phase-0 stub — Track A fills out the body. Returns { ok } so Track B
 *  can call this handler safely against the schema lock. */
export async function handleMemoryConfirmSubmitted({ threadId, postUrl }) {
  if (!threadId) return { ok: false };
  await upsertThreadMemory(threadId, (prior) => {
    if (!prior || !Array.isArray(prior.interactions) || prior.interactions.length === 0) {
      return prior; // nothing to mark
    }
    const interactions = prior.interactions.slice();
    const last = interactions[interactions.length - 1];
    last.submittedAt = Date.now();
    if (postUrl) last.postUrl = postUrl;
    return { ...prior, lastVisitedAt: Date.now(), interactions };
  });
  return { ok: true };
}

/** Popup reads thread memory to show the "↩ N prior replies in this
 *  thread" badge + the prior reply list. */
export async function handleMemoryGetThread({ threadId }) {
  const thread = await getThreadMemory(threadId);
  return { thread };
}
