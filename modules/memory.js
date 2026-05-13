// ===== Memory module =====
// All memory-related concerns: episodic events, thread continuity,
// per-subreddit profile distillation, outcomes sampling, daily catchup,
// prompt block builders, and the message handlers the popup talks to.
//
// Depends on ai.js for llmCall + pickProviderForTask (distillation
// passes the user's preferred distill-provider id explicitly so this
// module has no compile-time dependency on memory prefs from elsewhere).

import { llmCall, pickProviderForTask } from "./ai.js";

// ===== Memory: episodic events + thread continuity (P1 storage) =====
//
// P1 lays the storage foundation. Distillation + retrieval injection
// land in P2; UI surfaces in P3. The shapes here match the spec at
// docs/superpowers/specs/2026-05-12-memory-management-design.md and
// are append-write only — no consumer code yet beyond writes.

export const EPISODIC_KEY = "episodicMemory";
export const EPISODIC_CAP_GLOBAL = 2000;
export const EPISODIC_CAP_PER_SUB_FLOOR = 30;
export const THREAD_KEY = "threadMemory";
export const THREAD_CAP = 200;
export const THREAD_INTERACTION_CAP = 20;
export const SUB_PROFILES_KEY = "subProfiles";
export const MEMORY_PREFS_KEY = "memoryPrefs";
export const DISTILL_TRIGGER_EVENT_COUNT = 10;
export const DISTILL_TRIGGER_AGE_MS = 24 * 60 * 60 * 1000;
export const DISTILL_RATELIMIT_BACKOFF_MS = 60 * 60 * 1000;
export const DAILY_ALARM_NAME = "memory.daily.catchup";
export const OUTCOMES_ALARM_NAME = "outcomes.daily";
export const OUTCOMES_FETCH_CAP_PER_RUN = 10;
const OUTCOMES_SAMPLE_TTL_MS = 24 * 60 * 60 * 1000;
const OUTCOMES_FOLLOWUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const MEMORY_PREFS_DEFAULTS = {
  autoDistill: true,
  distillationModel: "",   // empty = use active provider; set to a saved provider id to override
  retainEpisodicDays: 90,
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

/**
 * Append a fully-shaped episodic event. Evicts oldest entries from the
 * sub with the most events when the global cap is exceeded, preserving
 * the per-sub floor so infrequently-used subs aren't starved.
 */
export async function appendEpisodic(event) {
  try {
    const { [EPISODIC_KEY]: list = [] } = await chrome.storage.local.get(EPISODIC_KEY);
    list.push(event);
    if (list.length > EPISODIC_CAP_GLOBAL) evictEpisodic(list);
    await chrome.storage.local.set({ [EPISODIC_KEY]: list });
  } catch (e) {
    console.warn("[memory] appendEpisodic failed:", e);
  }
}

export function evictEpisodic(list) {
  // Count per sub; find the sub with the most events; drop its oldest.
  // If every sub is already at floor, drop globally-oldest regardless.
  while (list.length > EPISODIC_CAP_GLOBAL) {
    const counts = {};
    for (const e of list) counts[e.sub] = (counts[e.sub] || 0) + 1;
    let maxSub = null;
    let maxCount = 0;
    for (const [sub, c] of Object.entries(counts)) {
      if (c > maxCount && c > EPISODIC_CAP_PER_SUB_FLOOR) {
        maxSub = sub;
        maxCount = c;
      }
    }
    if (!maxSub) {
      // Every sub at-or-below floor — drop globally oldest.
      list.shift();
      continue;
    }
    for (let i = 0; i < list.length; i++) {
      if (list[i].sub === maxSub) { list.splice(i, 1); break; }
    }
  }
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

// Light hash for pageContextHash — collisions are fine for dedupe purposes.
export function fnv1aHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16);
}

/**
 * Trim a long topic string to a one-line summary. Removes the
 * VIRAL CONTEXT / USER INTENT / Post: / Body: scaffolding the prompt
 * accumulated and keeps the first meaningful prose line.
 */
export function summarizeTopic(topic) {
  if (!topic) return "";
  const stripped = String(topic)
    .replace(/===[^=]*===[\s\S]*?===[^=]*===\s*/g, "") // remove our blocks
    .replace(/^USER INTENT:\s*/m, "")
    .replace(/^Post:\s*/m, "")
    .replace(/^Body:\s*/m, "")
    .trim();
  const firstLine = stripped.split(/\n/).find((l) => l.trim().length > 10) || stripped;
  return firstLine.slice(0, 180);
}

/** Strip out any auto-prepended block so we can isolate the user's intent. */
export function extractIntent(topic) {
  if (!topic) return "";
  const m = String(topic).match(/USER INTENT:\s*([\s\S]+?)(?:\n\n|$)/);
  if (m) return m[1].trim().slice(0, 200);
  // No tagged intent — fall back to a short summary of whatever's there.
  return summarizeTopic(topic).slice(0, 200);
}

// ===== P2: SubProfile storage + distillation =====

export function emptyProfile(sub) {
  return {
    sub,
    updatedAt: 0,
    generationCount: 0,
    lastDistilledAt: 0,
    lastDistilledEventTs: 0,
    lastDistillationError: null,
    rateLimitedUntil: 0,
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

  if (fresh.writingStyle && typeof fresh.writingStyle === "object") {
    out.writingStyle = { ...base.writingStyle, ...fresh.writingStyle };
    if (fresh.writingStyle.lengthRange) {
      out.writingStyle.lengthRange = {
        ...base.writingStyle.lengthRange,
        ...fresh.writingStyle.lengthRange
      };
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

  for (const cat of ["openerPatterns", "bannedPhrases", "communityTaboos"]) {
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

export function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

/** Pull recent episodic events for a given sub (most recent last). */
export async function getEpisodicForSub(sub, limit) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  const { [EPISODIC_KEY]: list = [] } = await chrome.storage.local.get(EPISODIC_KEY);
  const out = [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].sub === key) {
      out.push(list[i]);
      if (out.length >= limit) break;
    }
  }
  return out.reverse();
}

export function condenseEpisodicForPrompt(events) {
  return events.map((e, i) => {
    const head = `#${i + 1} [${e.mode || "?"}${e.tone && e.tone !== "default" ? "/" + e.tone : ""}]`;
    const intent = e.intent ? ` intent: ${e.intent}` : "";
    const ctx = e.pageContextSummary ? ` ctx: ${e.pageContextSummary}` : "";
    const out = e.output ? `\n   out: ${String(e.output).slice(0, 220)}` : "";
    const posted = e.posted ? " (posted)" : "";
    return `${head}${intent}${ctx}${out}${posted}`;
  }).join("\n");
}

/** Pull thread interactions belonging to a sub that have a sampled
 *  outcome. Returns shaped records the distillation prompt can ingest
 *  directly: { text, upvotes, removed, mode }. Mode is inferred from the
 *  postUrl shape — `/comments/<id>/<slug>/<commentId>` paths are
 *  comments, plain post permalinks are posts. */
export async function getOutcomesForSub(sub) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return [];
  const subSegment = `/r/${key}/`;
  const { [THREAD_KEY]: threadMemory = {} } = await chrome.storage.local.get(THREAD_KEY);
  if (!threadMemory || typeof threadMemory !== "object") return [];

  const out = [];
  for (const thread of Object.values(threadMemory)) {
    if (!thread || !Array.isArray(thread.interactions)) continue;
    for (const it of thread.interactions) {
      if (!it || !it.outcome || !it.postUrl) continue;
      // Case-insensitive sub match so `/r/MakeABuck/` and `/r/makeabuck/`
      // both resolve to the same key.
      if (!String(it.postUrl).toLowerCase().includes(subSegment)) continue;
      out.push({
        text: String(it.userGenerated || "").slice(0, 400),
        upvotes: Number.isFinite(it.outcome.upvotes) ? it.outcome.upvotes : 0,
        removed: !!it.outcome.removed,
        mode: detectModeFromPostUrl(it.postUrl, it),
      });
    }
  }
  return out;
}

/** Best-effort: tell post vs comment from the URL shape. A Reddit
 *  comment permalink has a sixth path segment after /comments/<id>/<slug>/,
 *  the comment id. Falls back to `interaction.commentId` if URL parsing
 *  is ambiguous. */
export function detectModeFromPostUrl(postUrl, interaction) {
  try {
    const u = new URL(postUrl, "https://www.reddit.com");
    const parts = u.pathname.split("/").filter(Boolean);
    // ["r", sub, "comments", id, slug, optional-commentId]
    const ci = parts.indexOf("comments");
    if (ci !== -1 && parts.length > ci + 4) return "comment";
  } catch (_) { /* fall through */ }
  if (interaction && interaction.commentId) return "comment";
  return "post";
}

export function buildDistillationPrompt({ sub, events, hotPosts, rules, priorProfile, pinned, outcomes }) {
  const hotBlock = (hotPosts || []).slice(0, 10).map((p, i) =>
    `#${i + 1} (${p.score || 0}↑) ${p.title || ""}${p.body ? "\n   " + String(p.body).slice(0, 240) : ""}`
  ).join("\n");
  const rulesBlock = (rules || []).slice(0, 8).map((r) =>
    `- ${r.shortName || ""}: ${String(r.description || "").slice(0, 160)}`
  ).join("\n");

  // Split user-submitted outcomes into winners / losers so the LLM gets
  // an explicit "this landed" vs "this died" signal alongside the hot
  // posts (which are someone else's text). >10 upvotes and not removed
  // counts as a win; removed OR <2 upvotes counts as a fail. Anything
  // in between is ambiguous and skipped.
  const outcomesList = Array.isArray(outcomes) ? outcomes : [];
  const landed = outcomesList.filter((o) => o && !o.removed && (o.upvotes || 0) > 10);
  const failed = outcomesList.filter((o) => o && (o.removed || (o.upvotes || 0) < 2));
  const fmtOutcome = (o, i) => {
    const tag = `[${o.mode || "?"}${o.removed ? " · removed" : ""} · ${o.upvotes || 0}↑]`;
    const text = String(o.text || "").replace(/\s+/g, " ").slice(0, 280);
    return `#${i + 1} ${tag} ${text}`;
  };
  const landedBlock = landed.length ? landed.slice(0, 8).map(fmtOutcome).join("\n") : "  (none yet)";
  const failedBlock = failed.length ? failed.slice(0, 8).map(fmtOutcome).join("\n") : "  (none yet)";

  const priorJson = priorProfile ? JSON.stringify({
    writingStyle: priorProfile.writingStyle,
    whatWorksForPosts: priorProfile.whatWorksForPosts,
    whatFailsForPosts: priorProfile.whatFailsForPosts,
    whatWorksForComments: priorProfile.whatWorksForComments,
    whatFailsForComments: priorProfile.whatFailsForComments,
    whatWorks: priorProfile.whatWorks,
    whatFails: priorProfile.whatFails,
    openerPatterns: priorProfile.openerPatterns,
    viralFormulas: priorProfile.viralFormulas,
    bannedPhrases: priorProfile.bannedPhrases,
    communityTaboos: priorProfile.communityTaboos,
  }, null, 2) : "null";
  const pinnedJson = JSON.stringify(pinned || [], null, 2);

  return [
    `You're a Reddit community analyst building a profile for r/${sub}.`,
    ``,
    `INPUTS:`,
    `- Recent hot posts that succeeded on this sub:`,
    hotBlock || "  (none cached)",
    ``,
    `- Recent generations the user produced for this sub:`,
    events.length ? condenseEpisodicForPrompt(events) : "  (none)",
    ``,
    `POSTS THAT LANDED (user-submitted, >10 upvotes, not removed):`,
    landedBlock,
    ``,
    `POSTS THAT FAILED (user-submitted, removed OR <2 upvotes):`,
    failedBlock,
    ``,
    `- Subreddit rules:`,
    rulesBlock || "  (none)",
    ``,
    `- Existing community profile (refine — don't reset):`,
    priorJson,
    ``,
    `- User's pinned edits (preserve EXACTLY in your output):`,
    pinnedJson,
    ``,
    `OUTPUT a JSON object with EXACTLY these keys:`,
    `  writingStyle, whatWorksForPosts, whatFailsForPosts,`,
    `  whatWorksForComments, whatFailsForComments,`,
    `  openerPatterns, viralFormulas, bannedPhrases, communityTaboos`,
    ``,
    `Shape:`,
    `  writingStyle: { tone: string[], voice: string, lengthRange: { post: [min,max], comment: [min,max] }, formality: "low"|"medium"|"high" }`,
    `  whatWorksForPosts: [{ pattern: string, confidence: number 0..1 }]`,
    `  whatFailsForPosts: [{ pattern: string, confidence: number 0..1 }]`,
    `  whatWorksForComments: [{ pattern: string, confidence: number 0..1 }]`,
    `  whatFailsForComments: [{ pattern: string, confidence: number 0..1 }]`,
    `  openerPatterns: string[]`,
    `  viralFormulas: [{ name: string, structure: string }]`,
    `  bannedPhrases: string[]`,
    `  communityTaboos: string[]`,
    ``,
    `RULES:`,
    `- Be specific. "underdog founder narrative" > "be authentic".`,
    `- 5-10 items per list. Quality over quantity.`,
    `- The "...ForPosts" lists describe what works/fails for top-level POSTS (titles, hooks, body structure).`,
    `- The "...ForComments" lists describe what works/fails for COMMENTS (replies inside a thread — tone, length, agreeability).`,
    `- Use POSTS THAT LANDED / FAILED as the strongest signal — those are this user's own data.`,
    `- DO NOT contradict the user's pinned edits.`,
    `- If the existing profile has good items, keep them — only replace ones that the new data contradicts.`,
    ``,
    `OUTPUT ONLY the JSON. No prose, no markdown fences.`
  ].join("\n");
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

// Single-flight gate so two distillations of the same sub can't race.
export const _distillInFlight = new Map();

/** Run a distillation pass for one sub. Returns the merged profile,
 *  or null on failure (existing profile untouched). */
export async function distillSubProfile(sub, opts = {}) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return null;
  if (_distillInFlight.has(key)) return _distillInFlight.get(key);

  const work = (async () => {
    const prior = (await getSubProfile(key)) || emptyProfile(key);
    if (prior.rateLimitedUntil && Date.now() < prior.rateLimitedUntil && !opts.force) {
      return prior;
    }

    const events = await getEpisodicForSub(key, 30);
    if (events.length === 0 && !prior.generationCount && !opts.force) {
      return prior; // Nothing to learn from yet.
    }

    const [{ subRulesCache = {} }, { hotPostsCache = {} }] = await Promise.all([
      chrome.storage.local.get("subRulesCache"),
      chrome.storage.local.get("hotPostsCache"),
    ]);
    const rules = subRulesCache[key]?.rules || [];
    const hotPosts = hotPostsCache[key]?.posts || [];

    const pinned = [
      ...(prior.whatWorks || []).filter((i) => i?.pinned),
      ...(prior.whatFails || []).filter((i) => i?.pinned),
      ...(prior.whatWorksForPosts || []).filter((i) => i?.pinned),
      ...(prior.whatFailsForPosts || []).filter((i) => i?.pinned),
      ...(prior.whatWorksForComments || []).filter((i) => i?.pinned),
      ...(prior.whatFailsForComments || []).filter((i) => i?.pinned),
    ];

    const outcomes = await getOutcomesForSub(key);

    const prompt = buildDistillationPrompt({
      sub: key, events, hotPosts, rules, priorProfile: prior, pinned, outcomes
    });

    let raw = null;
    let usedModel = "active";
    try {
      // The ai module decoupled distill resolution from memory prefs —
      // the caller passes the preferred provider id explicitly.
      const prefs = await getMemoryPrefs();
      const distillationModel = prefs.distillationModel;
      const cfg = await pickProviderForTask("distill", { distillationModel });
      if (!cfg) {
        await saveSubProfile({ ...prior, lastDistillationError: "no-provider", updatedAt: Date.now() });
        return prior;
      }
      usedModel = cfg.providerId;
      raw = await llmCall(prompt, { task: "distill", distillationModel });
    } catch (e) {
      const msg = String(e?.message || e);
      const isRate = /429|rate/i.test(msg);
      const patch = {
        ...prior,
        lastDistillationError: msg.slice(0, 200),
        rateLimitedUntil: isRate ? Date.now() + DISTILL_RATELIMIT_BACKOFF_MS : 0,
        updatedAt: Date.now()
      };
      await saveSubProfile(patch);
      return prior;
    }

    const parsed = parseDistillationJson(raw);
    if (!parsed) {
      await saveSubProfile({ ...prior, lastDistillationError: "parse-failed", updatedAt: Date.now() });
      return prior;
    }

    const merged = mergeProfiles(prior, parsed, key);
    const eventsCount = await countEpisodicForSub(key);
    const distilledAt = Date.now();
    // Cap lastDistilledEventTs to the timestamp of the last event we
    // actually fed in. Anything appended *after* this point is NOT
    // included in the purge below — we only discard raw signal that
    // was actually consumed.
    const lastDistilledEventTs = events.length
      ? events[events.length - 1].ts
      : prior.lastDistilledEventTs || 0;
    const next = {
      ...merged,
      sub: key,
      updatedAt: distilledAt,
      lastDistilledAt: distilledAt,
      lastDistilledEventTs,
      generationCount: eventsCount,
      lastDistillationError: null,
      rateLimitedUntil: 0,
      lastDistillationModel: usedModel
    };
    await saveSubProfile(next);

    // Funnel: raw → distilled → discard raw. Only purge events that
    // actually fed this pass (ts <= lastDistilledEventTs) and only
    // thread interactions that have already been sampled AND were
    // submitted before this distillation timestamp.
    try {
      await purgeAfterDistillation({
        sub: key,
        lastDistilledEventTs,
        distilledAt,
      });
    } catch (e) {
      console.warn("[memory] purge after distillation failed for", key, e);
    }

    return next;
  })().finally(() => _distillInFlight.delete(key));

  _distillInFlight.set(key, work);
  return work;
}

export async function countEpisodicForSub(sub) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  const { [EPISODIC_KEY]: list = [] } = await chrome.storage.local.get(EPISODIC_KEY);
  let n = 0;
  for (const e of list) if (e.sub === key) n++;
  return n;
}

/** Funnel discard step. Called after a distillation pass successfully
 *  saves a new profile for `sub`:
 *
 *  - Drops episodic events for `sub` whose ts <= lastDistilledEventTs
 *    (i.e. the events that actually fed this distillation; newer ones
 *    stay for the next pass).
 *  - Drops thread interactions whose outcome.sampledAt is set AND
 *    whose submittedAt is < distilledAt AND whose postUrl belongs to
 *    this sub. Removes the whole thread record when its interactions
 *    array becomes empty.
 *
 *  Conservative on purpose: never touches events that weren't part of
 *  the distillation window, never touches interactions that haven't
 *  been sampled yet (outcome still missing). */
export async function purgeAfterDistillation({ sub, lastDistilledEventTs, distilledAt }) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return;

  // 1) Prune episodic events that fed this distillation.
  try {
    const { [EPISODIC_KEY]: list = [] } = await chrome.storage.local.get(EPISODIC_KEY);
    if (Array.isArray(list) && list.length) {
      const kept = list.filter((e) => {
        if (!e) return false;
        if (e.sub !== key) return true; // not our sub — leave alone
        const ts = e.ts || 0;
        // Drop only events whose ts is at or before the cutoff.
        return !(ts && lastDistilledEventTs && ts <= lastDistilledEventTs);
      });
      if (kept.length !== list.length) {
        await chrome.storage.local.set({ [EPISODIC_KEY]: kept });
      }
    }
  } catch (e) {
    console.warn("[memory] episodic purge failed:", e);
  }

  // 2) Prune thread interactions that were already sampled + submitted
  //    before this distillation.
  try {
    const { [THREAD_KEY]: threadMemory = {} } = await chrome.storage.local.get(THREAD_KEY);
    if (!threadMemory || typeof threadMemory !== "object") return;

    const subSegment = `/r/${key}/`;
    let mutated = false;

    for (const [threadId, thread] of Object.entries(threadMemory)) {
      if (!thread || !Array.isArray(thread.interactions)) continue;

      const keptInteractions = thread.interactions.filter((it) => {
        if (!it) return false;
        // Only consider interactions belonging to this sub.
        const inSub = it.postUrl && String(it.postUrl).toLowerCase().includes(subSegment);
        if (!inSub) return true;
        const sampled = it.outcome && it.outcome.sampledAt;
        const submittedBeforeDistill = it.submittedAt && it.submittedAt < distilledAt;
        // Drop only if BOTH conditions hold.
        return !(sampled && submittedBeforeDistill);
      });

      if (keptInteractions.length !== thread.interactions.length) {
        mutated = true;
        if (keptInteractions.length === 0) {
          delete threadMemory[threadId];
        } else {
          threadMemory[threadId] = { ...thread, interactions: keptInteractions };
        }
      }
    }

    if (mutated) {
      await chrome.storage.local.set({ [THREAD_KEY]: threadMemory });
    }
  } catch (e) {
    console.warn("[memory] thread purge failed:", e);
  }
}

/** Decide whether to kick off a distillation for `sub`. Cheap, runs
 *  after every successful generate. */
export async function maybeDistill(sub, opts = {}) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return;
  const prefs = await getMemoryPrefs();
  if (!prefs.autoDistill && !opts.force) return;

  const profile = (await getSubProfile(key)) || emptyProfile(key);
  if (profile.rateLimitedUntil && Date.now() < profile.rateLimitedUntil) return;

  const events = await getEpisodicForSub(key, 200);
  const lastTs = profile.lastDistilledEventTs || 0;
  const newSince = events.filter((e) => (e.ts || 0) > lastTs).length;
  const ageMs = profile.lastDistilledAt ? Date.now() - profile.lastDistilledAt : Infinity;

  const eligible =
    opts.force ||
    newSince >= DISTILL_TRIGGER_EVENT_COUNT ||
    (events.length > 0 && ageMs >= DISTILL_TRIGGER_AGE_MS);

  if (!eligible) return;
  // Fire-and-forget; failures inside are non-fatal.
  distillSubProfile(key).catch(() => {});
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

  const lines = [`=== r/${sub} MEMORY (${profile.generationCount || 0} gens) ===`];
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

// ===== Outcomes sampling =====

/** Daily alarm sampler: walks threadMemory, finds interactions that have
 *  been submitted to Reddit (have submittedAt + postUrl) and either have
 *  never been sampled, were sampled >24h ago, or were submitted within
 *  the 7-day follow-up window. Fetches the Reddit JSON for each post,
 *  records score/comment count/removed status under `outcome`.
 *
 *  Capped at OUTCOMES_FETCH_CAP_PER_RUN (10) per run so we stay polite to
 *  Reddit. Failures are non-fatal — outcome stays unset and the next run
 *  retries. */
export async function runOutcomesSample() {
  try {
    const { [THREAD_KEY]: threadMemory = {} } = await chrome.storage.local.get(THREAD_KEY);
    if (!threadMemory || typeof threadMemory !== "object") return;

    const now = Date.now();
    const candidates = []; // { threadId, idx, postUrl }
    for (const [threadId, thread] of Object.entries(threadMemory)) {
      if (!thread || !Array.isArray(thread.interactions)) continue;
      for (let i = 0; i < thread.interactions.length; i++) {
        const it = thread.interactions[i];
        if (!it || !it.submittedAt || !it.postUrl) continue;
        const sampledAt = it.outcome?.sampledAt || 0;
        const submittedAt = it.submittedAt || 0;
        const noOutcome = !it.outcome;
        const stale = sampledAt && (now - sampledAt) > OUTCOMES_SAMPLE_TTL_MS;
        const inFollowupWindow = submittedAt && (now - submittedAt) < OUTCOMES_FOLLOWUP_WINDOW_MS;
        // Sample if: never sampled, OR last sample is stale, OR still within
        // the 7-day follow-up window (catches early-day growth even if a
        // sample was taken yesterday).
        if (noOutcome || stale || inFollowupWindow) {
          candidates.push({ threadId, idx: i, postUrl: it.postUrl });
        }
      }
    }

    if (candidates.length === 0) return;

    // Prioritise never-sampled first, then oldest-sample first. Keeps the
    // backlog draining instead of hammering the same record.
    candidates.sort((a, b) => {
      const ao = threadMemory[a.threadId].interactions[a.idx].outcome?.sampledAt || 0;
      const bo = threadMemory[b.threadId].interactions[b.idx].outcome?.sampledAt || 0;
      return ao - bo;
    });

    const batch = candidates.slice(0, OUTCOMES_FETCH_CAP_PER_RUN);
    let mutated = false;

    for (const c of batch) {
      try {
        const outcome = await fetchOutcomeForPostUrl(c.postUrl);
        if (!outcome) continue;
        const thread = threadMemory[c.threadId];
        if (!thread || !Array.isArray(thread.interactions)) continue;
        const it = thread.interactions[c.idx];
        if (!it) continue;
        it.outcome = outcome;
        mutated = true;
      } catch (e) {
        // Non-fatal — leave outcome unset, next run retries.
        console.warn("[outcomes] sample failed for", c.postUrl, e?.message || e);
      }
    }

    if (mutated) {
      await chrome.storage.local.set({ [THREAD_KEY]: threadMemory });
    }
  } catch (e) {
    console.warn("[outcomes] runOutcomesSample failed:", e);
  }
}

/** Fetch a single Reddit post's outcome (upvotes / comment count / removed
 *  status) from `<postUrl>.json`. Mirrors fetchHotPosts' fallback to
 *  old.reddit on 403/429. Returns null on failure so the caller leaves
 *  the prior outcome untouched. */
export async function fetchOutcomeForPostUrl(postUrl) {
  if (!postUrl) return null;
  const jsonUrl = buildRedditJsonUrl(postUrl);
  if (!jsonUrl) return null;

  let res;
  try {
    res = await fetch(jsonUrl, { credentials: "include" });
    if (res.status === 403 || res.status === 429) {
      const oldUrl = jsonUrl.replace("://www.reddit.com", "://old.reddit.com");
      res = await fetch(oldUrl, { credentials: "include" });
    }
  } catch (e) {
    return null;
  }
  if (!res || !res.ok) return null;

  let json;
  try { json = await res.json(); } catch { return null; }

  // Reddit single-post endpoint returns [postListing, commentListing].
  const postListing = Array.isArray(json) ? json[0] : json;
  const postData = postListing?.data?.children?.[0]?.data;
  if (!postData) return null;

  const upvotes = Number.isFinite(postData.score) ? postData.score : 0;
  const commentCount = Number.isFinite(postData.num_comments) ? postData.num_comments : 0;
  const removed = !!(postData.removed_by_category || postData.removed);

  return {
    sampledAt: Date.now(),
    upvotes,
    commentCount,
    removed,
  };
}

/** Normalize a Reddit post URL into the JSON endpoint variant. Accepts
 *  www.reddit.com / old.reddit.com / np.reddit.com / reddit.com / paths
 *  with or without trailing slash; returns null for non-Reddit input. */
export function buildRedditJsonUrl(postUrl) {
  if (!postUrl) return null;
  let s = String(postUrl).trim();
  if (!s) return null;
  // Drop any query string / hash before tacking on .json.
  s = s.split("#")[0].split("?")[0];
  if (s.endsWith("/")) s = s.slice(0, -1);
  if (s.endsWith(".json")) return s.startsWith("http") ? s : `https://www.reddit.com${s}`;
  if (/^https?:\/\//i.test(s)) {
    // Force www.reddit.com so the JSON endpoint is consistent; the 403
    // fallback in the caller will retry against old.reddit.
    s = s.replace(/^https?:\/\/(?:www\.|old\.|np\.)?reddit\.com/i, "https://www.reddit.com");
    return s + ".json";
  }
  if (s.startsWith("/")) return `https://www.reddit.com${s}.json`;
  return null;
}

/** Kept for back-compat: anything importing the old stub name still
 *  works. Prefer runOutcomesSample directly. */
export async function outcomesScheduleSample() { return runOutcomesSample(); }

// ===== Daily catchup + pruning + alarms =====

/** Prune episodic + thread by age, respecting memoryPrefs.retain* days.
 *  retain == 0 means "keep forever". Returns counts for logging. */
export async function pruneByAge() {
  const prefs = await getMemoryPrefs();
  const epDays = prefs.retainEpisodicDays;
  const thDays = prefs.retainThreadDays;
  const now = Date.now();
  let prunedEp = 0, prunedTh = 0;

  if (typeof epDays === "number" && epDays > 0) {
    const cutoff = now - epDays * 24 * 60 * 60 * 1000;
    const { [EPISODIC_KEY]: list = [] } = await chrome.storage.local.get(EPISODIC_KEY);
    const next = list.filter((e) => (e.ts || 0) >= cutoff);
    prunedEp = list.length - next.length;
    if (prunedEp > 0) await chrome.storage.local.set({ [EPISODIC_KEY]: next });
  }

  if (typeof thDays === "number" && thDays > 0) {
    const cutoff = now - thDays * 24 * 60 * 60 * 1000;
    const { [THREAD_KEY]: threads = {} } = await chrome.storage.local.get(THREAD_KEY);
    const ids = Object.keys(threads);
    for (const id of ids) {
      const t = threads[id];
      if (!t) { delete threads[id]; prunedTh++; continue; }
      if ((t.lastVisitedAt || t.firstSeenAt || 0) < cutoff) {
        delete threads[id];
        prunedTh++;
      }
    }
    if (prunedTh > 0) await chrome.storage.local.set({ [THREAD_KEY]: threads });
  }

  return { prunedEp, prunedTh };
}

// Ensure the daily memory catchup alarm is registered. Runs on install
// and on every service-worker startup (cheap idempotent create).
export async function ensureDailyMemoryAlarm() {
  try {
    const existing = await chrome.alarms.get(DAILY_ALARM_NAME);
    if (!existing) {
      await chrome.alarms.create(DAILY_ALARM_NAME, {
        delayInMinutes: 60,
        periodInMinutes: 24 * 60
      });
    }
  } catch (_) {}
}

// Ensure the daily outcomes-sampling alarm is registered. Same idempotent
// install pattern as ensureDailyMemoryAlarm — runs on install + SW boot.
export async function ensureOutcomesDailyAlarm() {
  try {
    const existing = await chrome.alarms.get(OUTCOMES_ALARM_NAME);
    if (!existing) {
      await chrome.alarms.create(OUTCOMES_ALARM_NAME, {
        delayInMinutes: 90,
        periodInMinutes: 24 * 60
      });
    }
  } catch (_) {}
}

/** Walks every sub that has a profile and any sub with episodic events
 *  but no profile yet; calls maybeDistill for stale ones. Also runs
 *  age-based pruning per memoryPrefs.retain* days. Daily cadence. */
export async function runDailyMemoryCatchup() {
  try {
    // Prune first so distillation sees the trimmed event window.
    try { await pruneByAge(); } catch (_) {}

    const prefs = await getMemoryPrefs();
    if (!prefs.autoDistill) return;

    const [{ [SUB_PROFILES_KEY]: profiles = {} }, { [EPISODIC_KEY]: events = [] }] =
      await Promise.all([
        chrome.storage.local.get(SUB_PROFILES_KEY),
        chrome.storage.local.get(EPISODIC_KEY),
      ]);

    const subs = new Set(Object.keys(profiles));
    for (const e of events) if (e.sub) subs.add(e.sub);

    for (const sub of subs) {
      try { await maybeDistill(sub); } catch (_) {}
    }
  } catch (e) {
    console.warn("[memory] daily catchup failed:", e);
  }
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

export async function handleMemoryDistillSub({ sub, force }) {
  try {
    const profile = await distillSubProfile(sub, { force: !!force });
    return { ok: true, profile };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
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
    [EPISODIC_KEY]: [],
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

/* ===== Thread interaction schema (Phase 0 lock) =====
 *
 * threadMemory[threadId].interactions[i] = {
 *   commentId: string | null,
 *   parentChain: string[],
 *   userGenerated: string,         // the text we filled into Reddit's box
 *   filledAt: number,              // ts when popup successfully injected
 *   submittedAt?: number,          // ts when content script detected the
 *                                  //   user pressed Reddit's submit button
 *   postUrl?: string,              // resolved Reddit URL (set for new
 *                                  //   posts via tabs.onUpdated redirect)
 *   outcome?: {                    // sampled async by the daily alarm
 *     sampledAt: number,
 *     upvotes: number,
 *     commentCount: number,
 *     removed: boolean,
 *   }
 * }
 *
 * Lifecycle: filled → submitted (optional) → outcome sampled (optional)
 *            → distillation consumes → record purged.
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
