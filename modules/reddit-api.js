// ===== Reddit API client =====
// Adapted from /Users/bishwasbhandari/Projects/reddit_to_llm_text — a cleaner
// fetch layer than what we had in reddit.js. Uses credentials: "include" so
// Reddit's logged-in JSON endpoints respond (anonymous requests from
// extension contexts now 403). Falls back to old.reddit.com on 403/429.
//
// Exports plain functions (not a class) to match the module style used
// elsewhere. State (cache TTL, retry counters) is per-call.

const BASE = "https://www.reddit.com";
const OLD_BASE = "https://old.reddit.com";
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch JSON from a Reddit endpoint with retries + old.reddit fallback.
 *  Includes user cookies so the request authenticates (anonymous requests
 *  now 403 from extension contexts). Returns parsed JSON or throws. */
async function fetchRedditJson(path) {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    for (const base of [BASE, OLD_BASE]) {
      try {
        const res = await fetch(base + path, { credentials: "include" });
        if (res.ok) return res.json();
        if (res.status === 404) throw new Error("Not found or private");
        if (res.status === 429 || res.status === 403) {
          // Try old.reddit before backing off.
          continue;
        }
        throw new Error("HTTP " + res.status + ": " + res.statusText);
      } catch (e) {
        lastError = e;
        // Bail to retry loop if 429/403; throw for genuine 404 etc.
        if (/Not found/.test(e.message)) throw e;
      }
    }
    const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt);
    await sleep(delay);
  }
  throw lastError || new Error("Reddit fetch failed after retries");
}

/** Fetch a single post + its full comment tree.
 *  Returns { post, comments, totalComments }. Comments are nested with
 *  `replies` arrays; each carries depth so the popup can indent them. */
export async function fetchPost(subreddit, postId) {
  const data = await fetchRedditJson(
    `/r/${encodeURIComponent(subreddit)}/comments/${encodeURIComponent(postId)}.json?raw_json=1`
  );
  return parsePostData(data);
}

/** Fetch a subreddit's listing (hot/new/top/rising). Returns an array of
 *  { subreddit, postId, title, permalink, score, num_comments }. */
export async function fetchSubredditPosts(subreddit, { sort = "hot", limit = 15, timeFilter } = {}) {
  let path = `/r/${encodeURIComponent(subreddit)}/${sort}.json?limit=${limit}&raw_json=1`;
  if (sort === "top" && timeFilter) path += `&t=${encodeURIComponent(timeFilter)}`;
  const data = await fetchRedditJson(path);
  return parseSubredditListing(data);
}

/** Fetch a sub's about/rules. Returns array of rule objects with a
 *  forbidsPromotion heuristic flag. Used by promote-flavor prompts. */
export async function fetchSubredditRules(subreddit) {
  const data = await fetchRedditJson(
    `/r/${encodeURIComponent(subreddit)}/about/rules.json`
  );
  return parseRules(data);
}

// ===== Parsers =====

function parsePostData(data) {
  if (!Array.isArray(data) || data.length < 2) {
    throw new Error("Invalid Reddit API response format");
  }
  const postData = data[0].data.children[0].data;
  const post = {
    id: postData.id,
    title: postData.title,
    author: postData.author,
    subreddit: postData.subreddit,
    score: postData.score,
    upvoteRatio: postData.upvote_ratio,
    numComments: postData.num_comments,
    created: postData.created_utc,
    selftext: postData.selftext || "",
    url: postData.url,
    permalink: BASE + postData.permalink,
    isVideo: !!postData.is_video,
    isSelf: !!postData.is_self,
    domain: postData.domain,
    flair: postData.link_flair_text || "",
  };
  const comments = parseComments(data[1].data.children, 0, null);
  return { post, comments, totalComments: countComments(comments) };
}

function parseComments(children, depth, parentId) {
  const out = [];
  for (const child of children) {
    if (child.kind === "t1") {
      const d = child.data;
      const c = {
        id: d.id,
        author: d.author,
        body: d.body || "",
        score: d.score,
        created: d.created_utc,
        edited: d.edited || false,
        depth,
        parentId,
        replies: [],
        isDeleted: d.author === "[deleted]" || d.body === "[deleted]",
        isRemoved: d.body === "[removed]",
        stickied: !!d.stickied,
        distinguished: d.distinguished || null,
      };
      if (d.replies && d.replies.data && d.replies.data.children) {
        c.replies = parseComments(d.replies.data.children, depth + 1, d.id);
      }
      out.push(c);
    } else if (child.kind === "more") {
      out.push({
        type: "more",
        count: child.data.count || 0,
        id: child.data.id,
        depth,
        parentId,
      });
    }
  }
  return out;
}

function countComments(comments) {
  let n = 0;
  for (const c of comments) {
    if (c.type === "more") continue;
    n++;
    if (c.replies && c.replies.length) n += countComments(c.replies);
  }
  return n;
}

function parseSubredditListing(data) {
  if (!data || !data.data || !data.data.children) {
    throw new Error("Invalid subreddit listing response");
  }
  return data.data.children
    .filter((child) => child.kind === "t3")
    .map((child) => ({
      subreddit: child.data.subreddit,
      postId: child.data.id,
      title: child.data.title,
      permalink: child.data.permalink,
      score: child.data.score || 0,
      numComments: child.data.num_comments || 0,
      author: child.data.author,
      created: child.data.created_utc,
      selftext: (child.data.selftext || "").slice(0, 800), // bounded for prompts
    }));
}

const SELF_PROMO_HEURISTIC = /(self[\s-]?promot|advertis|advertising|spam|9\s*:\s*1|9\s*-\s*1)/i;

function parseRules(data) {
  const raw = Array.isArray(data?.rules) ? data.rules : [];
  return raw.map((r) => ({
    shortName: r.short_name || r.shortName || "",
    description: r.description || r.violation_reason || "",
    kind: r.kind || "",
    priority: r.priority,
    forbidsPromotion: SELF_PROMO_HEURISTIC.test(
      (r.short_name || "") + " " + (r.description || "") + " " + (r.violation_reason || "")
    ),
  }));
}

// ===== Comment tree helpers (used by sub-study + thread-compress) =====

/** Flatten a nested comment tree into a single array, preserving depth.
 *  Filters out [removed]/[deleted] and "more" placeholders. */
export function flattenComments(comments) {
  const out = [];
  const walk = (list) => {
    for (const c of list) {
      if (c.type === "more") continue;
      if (c.isRemoved || c.isDeleted) continue;
      if (!c.body) continue;
      out.push(c);
      if (c.replies && c.replies.length) walk(c.replies);
    }
  };
  walk(comments);
  return out;
}

/** Diversity sample: top K_HIGH high-score, K_MID middle, K_LOW low-score
 *  (including negatives). Scales down for small threads. Used by sub-study
 *  so the LLM learns whatWorks (HIGH), baseline voice (MIDDLE), and
 *  taboos (LOW) from real upvote signal. */
export function sampleCommentsByScore(comments, { hi = 3, mid = 2, lo = 3 } = {}) {
  const sorted = flattenComments(comments).sort((a, b) => b.score - a.score);
  const n = sorted.length;
  if (n === 0) return [];
  if (n < 4) return sorted.map((c) => ({ ...c, bucket: "ALL" }));

  // Scale: if thread is small, shrink each bucket proportionally.
  const ratio = Math.min(1, n / (hi + mid + lo));
  const h = Math.max(1, Math.round(hi * ratio));
  const m = Math.max(1, Math.round(mid * ratio));
  const l = Math.max(1, Math.round(lo * ratio));

  const highSlice = sorted.slice(0, h).map((c) => ({ ...c, bucket: "HIGH" }));
  const lowSlice  = sorted.slice(-l).map((c) => ({ ...c, bucket: "LOW" }));
  // Middle window centred on the median, m wide.
  const midStart = Math.max(h, Math.floor((n - m) / 2));
  const midEnd = Math.min(n - l, midStart + m);
  const midSlice = sorted.slice(midStart, midEnd).map((c) => ({ ...c, bucket: "MIDDLE" }));

  return [...highSlice, ...midSlice, ...lowSlice];
}
