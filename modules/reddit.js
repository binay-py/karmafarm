// ===== Reddit module =====
// Everything Reddit-API-shaped: hot-posts fetch + cache, subreddit-rules
// fetch + cache, post-comments fetch, viral-block formatter, and the
// promotional-comment heuristic used by the persona suggester.
//
// All fetches use the user's session cookies (`credentials: "include"`)
// because Reddit's public JSON endpoints now 403 anonymous requests
// from extension contexts. On 403/429 we fall back to old.reddit which
// often has looser limits.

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
// Hot posts fetch + 15-min cache
// ============================================================
//
// Pulls /r/<sub>/hot.json so we can show the LLM what's currently
// working on that subreddit. The viral-block we inject into the prompt
// is the strongest signal for matching community taste — what titles
// get clicks, what body length lands, what tone the upvoters reward
// this week.
//
// Cached 15 min per sub in chrome.storage.local under hotPostsCache so
// we don't hammer the public API on every generate.

export const HOT_POSTS_CACHE_TTL_MS = 15 * 60 * 1000;

export async function fetchHotPosts(subreddit) {
  const sub = (subreddit || "").replace(/^r\//, "").toLowerCase();
  if (!sub) return [];

  const { hotPostsCache = {} } = await chrome.storage.local.get("hotPostsCache");
  const cached = hotPostsCache[sub];
  // Treat cache as stale if it predates the id/permalink fix — those
  // fields are required for the persona suggester's comment fetch.
  const cacheIsFresh = cached && Date.now() - cached.fetchedAt < HOT_POSTS_CACHE_TTL_MS;
  const cacheHasIds = !!cached?.posts?.[0]?.id;
  if (cacheIsFresh && cacheHasIds) {
    return cached.posts;
  }

  try {
    const url = `https://www.reddit.com/r/${encodeURIComponent(sub)}/hot.json?limit=15&raw_json=1`;
    let res = await fetch(url, { credentials: "include" });
    if (res.status === 403 || res.status === 429) {
      const oldUrl = `https://old.reddit.com/r/${encodeURIComponent(sub)}/hot.json?limit=15&raw_json=1`;
      res = await fetch(oldUrl, { credentials: "include" });
    }
    if (!res.ok) {
      console.warn("[hotPosts] HTTP", res.status, "for r/" + sub);
      return cached?.posts || []; // serve stale on transient fail
    }

    const json = await res.json();
    const children = json?.data?.children || [];
    const posts = children
      .map((c) => c.data)
      .filter((d) => d && !d.stickied && d.title)
      .slice(0, 10)
      .map((d) => ({
        id: d.id || "",
        permalink: d.permalink || "",
        title: String(d.title).slice(0, 220),
        body: d.is_self ? String(d.selftext || "").slice(0, 350) : "",
        score: d.score || 0,
        comments: d.num_comments || 0,
        author: d.author || "?",
      }));

    hotPostsCache[sub] = { posts, fetchedAt: Date.now() };
    await chrome.storage.local.set({ hotPostsCache });
    return posts;
  } catch (_) {
    return cached?.posts || [];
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
// Post-level comments fetch (used by persona suggester)
// ============================================================

/** Fetch top comments from a Reddit hot post. Returns up to `limit`
 *  comment objects {author, body, score}. Failure is non-fatal — []. */
export async function fetchPostTopComments(sub, postId, limit = 5) {
  try {
    const url = `https://www.reddit.com/r/${encodeURIComponent(sub)}/comments/${encodeURIComponent(postId)}.json?limit=${limit}&sort=top&raw_json=1`;
    let res = await fetch(url, { credentials: "include" });
    if (res.status === 403 || res.status === 429) {
      const alt = `https://old.reddit.com/r/${encodeURIComponent(sub)}/comments/${encodeURIComponent(postId)}.json?limit=${limit}&sort=top&raw_json=1`;
      res = await fetch(alt, { credentials: "include" });
    }
    if (!res.ok) return [];
    const json = await res.json();
    const children = json?.[1]?.data?.children || [];
    return children
      .map((c) => c.data)
      .filter((d) => d && d.body && !d.stickied)
      .slice(0, limit)
      .map((d) => ({ author: d.author || "?", body: String(d.body).slice(0, 600), score: d.score || 0 }));
  } catch (_) { return []; }
}

// ============================================================
// Subreddit rules fetch + 24-hr cache
// ============================================================
//
// Reddit exposes per-sub rules at /r/<sub>/about/rules.json — public,
// no auth. Cache for 24h in chrome.storage.local under subRulesCache.
// We also flag rules whose text matches a self-promotion heuristic so
// the prompt-builder can warn / soften promote-mode generations.

export const RULES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const SELF_PROMO_HEURISTIC = /(self[\s-]?promot|advertis|advertising|spam|9\s*:\s*1|9\s*-\s*1)/i;

export async function handleGetSubredditRules({ subreddit, force }) {
  try {
    const sub = (subreddit || "").replace(/^r\//, "").toLowerCase();
    if (!sub) return { success: false, error: "missing subreddit" };

    const { subRulesCache = {} } = await chrome.storage.local.get("subRulesCache");
    const cached = subRulesCache[sub];
    if (!force && cached && Date.now() - cached.fetchedAt < RULES_CACHE_TTL_MS) {
      return { success: true, rules: cached.rules, cached: true };
    }

    const url = `https://www.reddit.com/r/${encodeURIComponent(sub)}/about/rules.json`;
    let res = await fetch(url, { credentials: "include" });
    if (res.status === 403 || res.status === 429) {
      const oldUrl = `https://old.reddit.com/r/${encodeURIComponent(sub)}/about/rules.json`;
      res = await fetch(oldUrl, { credentials: "include" });
    }
    if (!res.ok) return { success: false, error: "HTTP " + res.status };
    const json = await res.json();

    const rawRules = Array.isArray(json.rules) ? json.rules : [];
    const rules = rawRules.map((r) => ({
      shortName: r.short_name || r.shortName || "",
      description: r.description || r.violation_reason || "",
      kind: r.kind || "",
      priority: r.priority,
      forbidsPromotion: SELF_PROMO_HEURISTIC.test(
        (r.short_name || "") + " " + (r.description || "") + " " + (r.violation_reason || "")
      ),
    }));

    subRulesCache[sub] = { rules, fetchedAt: Date.now() };
    await chrome.storage.local.set({ subRulesCache });

    return { success: true, rules, cached: false };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}
