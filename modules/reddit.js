// ===== Reddit module =====
// Caching + formatting wrappers around the unified Reddit client in
// modules/reddit-api.js. All actual network fetches go through that
// client, which carries the retry/backoff + old.reddit fallback adapted
// from reddit_to_llm_text. This module exists to:
//   - layer a 15-min hot-posts cache + caller-friendly post shape
//   - layer a 24-hr rules cache + handle the popup message API
//   - host text-classification helpers (PROMO_REGEX, looksLikePromotion)
//   - host the prompt-block formatter (formatHotPostsBlock)

import { fetchSubredditPosts, fetchSubredditRules } from "./reddit-api.js";

// ============================================================
// Promotional-comment heuristic
// ============================================================

/** Cheap heuristic: does this comment look promotional? Used to split
 *  mined comments into a promo bucket (for promote-persona suggestions)
 *  and a general bucket (for reply-persona suggestions). Better to
 *  under-classify (false negatives go into general) than to over-classify. */
export const PROMO_REGEX = new RegExp([
  "https?:\\/\\/",
  "\\bI\\s+(built|made|created|coded|wrote|launched|started|developed)\\b",
  "\\bI'?m\\s+(the\\s+)?(founder|creator|maker|dev|developer|building)\\b",
  "\\bmy\\s+(tool|app|project|service|product|startup|saas|site|library|extension)\\b",
  "\\b(check\\s+(it\\s+)?out|try\\s+it|free\\s+tier|open[-\\s]source|link\\s+in\\s+bio|shameless\\s+plug|DM\\s+me)\\b",
].join("|"), "i");

export function looksLikePromotion(text) {
  if (!text || typeof text !== "string") return false;
  return PROMO_REGEX.test(text);
}

// ============================================================
// Hot posts (15-min cache around reddit-api.js)
// ============================================================
//
// fetchSubredditPosts returns { subreddit, postId, title, permalink,
// score, numComments, author, created, selftext }. The legacy hot-posts
// callers (viral block, post-ideas suggester) expect a slightly different
// shape: { id, permalink, title, body, score, comments, author }. We
// adapt the shape here so the cached payload matches what every consumer
// already reads — no widespread caller churn needed.

export const HOT_POSTS_CACHE_TTL_MS = 15 * 60 * 1000;

export async function fetchHotPosts(subreddit) {
  const sub = (subreddit || "").replace(/^r\//, "").toLowerCase();
  if (!sub) return [];

  const { hotPostsCache = {} } = await chrome.storage.local.get("hotPostsCache");
  const cached = hotPostsCache[sub];
  const cacheIsFresh = cached && Date.now() - cached.fetchedAt < HOT_POSTS_CACHE_TTL_MS;
  const cacheHasIds = !!cached?.posts?.[0]?.id;
  if (cacheIsFresh && cacheHasIds) {
    return cached.posts;
  }

  try {
    const listings = await fetchSubredditPosts(sub, { sort: "hot", limit: 15 });
    const posts = (listings || [])
      .filter((l) => l && l.title)
      .slice(0, 10)
      .map((l) => ({
        id: l.postId || "",
        permalink: l.permalink || "",
        title: String(l.title).slice(0, 220),
        body: String(l.selftext || "").slice(0, 350),
        score: l.score || 0,
        comments: l.numComments || 0,
        author: l.author || "?",
      }));

    hotPostsCache[sub] = { posts, fetchedAt: Date.now() };
    await chrome.storage.local.set({ hotPostsCache });
    return posts;
  } catch (e) {
    console.warn("[hotPosts] fetch failed for r/" + sub + ":", e?.message || e);
    return cached?.posts || []; // serve stale on transient fail
  }
}

/** Format a tight block of what's hot on the sub — titles + scores only.
 *  Bodies are deliberately stripped: when full post bodies were included,
 *  the LLM would mimic them verbatim (cargo-cult quality regression) and
 *  the block cost ~400-500 tokens per generation for marginal extra signal. */
export function formatHotPostsBlock(sub, posts) {
  if (!posts || posts.length === 0) return "";
  const lines = [`=== HOT ON r/${sub} (titles ranked by score) ===`];
  posts.slice(0, 7).forEach((p) => {
    lines.push(`[${p.score}↑·${p.comments}c] ${p.title}`);
  });
  lines.push("=== END HOT ===");
  return lines.join("\n");
}

// ============================================================
// Subreddit rules (24-hr cache around reddit-api.js)
// ============================================================

export const RULES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export async function handleGetSubredditRules({ subreddit, force }) {
  try {
    const sub = (subreddit || "").replace(/^r\//, "").toLowerCase();
    if (!sub) return { success: false, error: "missing subreddit" };

    const { subRulesCache = {} } = await chrome.storage.local.get("subRulesCache");
    const cached = subRulesCache[sub];
    if (!force && cached && Date.now() - cached.fetchedAt < RULES_CACHE_TTL_MS) {
      return { success: true, rules: cached.rules, cached: true };
    }

    const rules = await fetchSubredditRules(sub);
    subRulesCache[sub] = { rules, fetchedAt: Date.now() };
    await chrome.storage.local.set({ subRulesCache });
    return { success: true, rules, cached: false };
  } catch (err) {
    return { success: false, error: String(err?.message || err) };
  }
}
