// ===== Thread compression module =====
// Compresses a Reddit post + thread to fit within a token budget for LLM
// consumption. Layered approach — cheapest first, only escalates when
// earlier layers don't get below the threshold.
//
//   L1: markdown strip + whitespace collapse           — always
//   L2: score-based pruning                            — always
//        keep post body + parent chain at full text;
//        truncate sibling comments to 200 chars;
//        drop low-score nested replies (depth ≥ 2, score < 1)
//   L3: Chrome native ai.summarizer.create()            — if available
//   L4: hard truncate with "…"                          — last resort
//
// "Too long" threshold: 8000 chars (~2000 tokens at 4 chars/token).
// Post body NEVER compressed — that's the user's question, full fidelity.

export const COMPRESS_THRESHOLD_CHARS = 8000;
const SIBLING_COMMENT_CHAR_CAP = 200;

/** Strip Reddit markdown + collapse whitespace. ~30% size reduction with
 *  zero info loss for LLM consumption. */
export function stripMarkdown(text) {
  if (!text) return "";
  return text
    .replace(/```[\s\S]*?```/g, " [code] ")             // fenced code
    .replace(/`([^`]+)`/g, "$1")                         // inline code
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")            // images → alt
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")             // [text](url) → text
    .replace(/^\s*>\s?/gm, "")                           // > quote markers
    .replace(/^\s*[-*+]\s+/gm, "- ")                     // bullet markers (keep dash)
    .replace(/^\s*\d+\.\s+/gm, "")                       // numbered list markers
    .replace(/\*\*([^*]+)\*\*/g, "$1")                   // **bold**
    .replace(/\*([^*]+)\*/g, "$1")                       // *italic*
    .replace(/__([^_]+)__/g, "$1")                       // __bold__
    .replace(/_([^_]+)_/g, "$1")                         // _italic_
    .replace(/~~([^~]+)~~/g, "$1")                       // ~~strike~~
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** Total char count for a thread bundle. Used to decide if compression
 *  is needed at all. */
export function threadCharCount({ postBody = "", parentChain = [], comments = [] }) {
  return postBody.length
    + parentChain.reduce((a, c) => a + (c.body || c.text || "").length, 0)
    + comments.reduce((a, c) => a + (c.body || c.text || "").length, 0);
}

/** Layer 2: prune by score. Returns a smaller comment list:
 *    - parent chain: full text, all kept
 *    - sibling top-K by score: text truncated to 200 chars
 *    - nested replies (depth ≥ 2) with score < 1: dropped
 *    - high-score nested kept */
export function scorePrune(comments, { keepTopK = 8 } = {}) {
  const flat = flatten(comments);
  // Always drop low-score noise.
  const filtered = flat.filter((c) => {
    if ((c.depth || 0) >= 2 && (c.score || 0) < 1) return false;
    return true;
  });
  // Keep top K by score, plus everything at depth 0-1.
  const topLevel = filtered.filter((c) => (c.depth || 0) < 2);
  const deeper = filtered.filter((c) => (c.depth || 0) >= 2);
  const deeperSorted = deeper.sort((a, b) => (b.score || 0) - (a.score || 0));
  const keep = [...topLevel, ...deeperSorted.slice(0, Math.max(0, keepTopK - topLevel.length))];
  // Truncate each kept comment's body to the per-comment cap.
  return keep.map((c) => ({
    ...c,
    body: truncate(stripMarkdown(c.body || c.text || ""), SIBLING_COMMENT_CHAR_CAP),
  }));
}

/** Flatten a nested comment tree into a single array, preserving depth. */
function flatten(comments) {
  const out = [];
  const walk = (list) => {
    for (const c of list || []) {
      if (c.type === "more") continue;
      if (c.isRemoved || c.isDeleted) continue;
      if (!(c.body || c.text)) continue;
      out.push(c);
      if (c.replies && c.replies.length) walk(c.replies);
    }
  };
  walk(comments);
  return out;
}

function truncate(text, max) {
  if (!text || text.length <= max) return text || "";
  return text.slice(0, max - 1).trimEnd() + "…";
}

/** Detect availability of Chrome's native on-device Summarizer API.
 *  Returns true only if the API exists AND is ready (model downloaded). */
async function chromeNativeSummarizerAvailable() {
  try {
    const ai = (globalThis.ai || globalThis.window?.ai);
    if (!ai?.summarizer?.capabilities) return false;
    const caps = await ai.summarizer.capabilities();
    return caps?.available === "readily";
  } catch (_) {
    return false;
  }
}

/** Layer 3: native Chrome summarization (Gemini Nano on-device).
 *  Returns the summary string, or null if API unavailable or fails. */
async function chromeNativeSummarize(text) {
  try {
    const ai = (globalThis.ai || globalThis.window?.ai);
    const summarizer = await ai.summarizer.create({
      format: "plain-text",
      type: "tldr",
      length: "long",
    });
    const summary = await summarizer.summarize(text);
    try { summarizer.destroy?.(); } catch (_) {}
    return summary;
  } catch (_) {
    return null;
  }
}

/** Compress a thread bundle to fit within the char budget.
 *  Returns { postBody, parentChain, comments, compressed: boolean }
 *  — post body is always kept verbatim (it's the question being answered).
 *
 *  Input shape:
 *    {
 *      postBody:    string,
 *      parentChain: Array<{ author, body, score, depth }>,
 *      comments:    Array<{ author, body, score, depth, replies? }>
 *    }
 */
export async function compressThread(input, { budget = COMPRESS_THRESHOLD_CHARS } = {}) {
  // L1: strip markdown on everything.
  const postBody = stripMarkdown(input.postBody || "");
  const parentChain = (input.parentChain || []).map((c) => ({
    ...c,
    body: stripMarkdown(c.body || c.text || ""),
  }));
  let comments = (input.comments || []).map((c) => deepStrip(c));

  const sizeNow = () =>
    postBody.length
    + parentChain.reduce((a, c) => a + (c.body || "").length, 0)
    + comments.reduce((a, c) => a + (c.body || "").length, 0);

  if (sizeNow() <= budget) {
    return { postBody, parentChain, comments, compressed: false };
  }

  // L2: score-prune.
  comments = scorePrune(comments);
  if (sizeNow() <= budget) {
    return { postBody, parentChain, comments, compressed: true };
  }

  // L3: native Chrome Summarizer on comment bulk (post + parent stay full).
  if (await chromeNativeSummarizerAvailable()) {
    const commentBulk = comments
      .map((c) => `${c.author || "user"} (${c.score || 0}↑): ${c.body || ""}`)
      .join("\n\n");
    const summary = await chromeNativeSummarize(commentBulk);
    if (summary) {
      comments = [{ author: "[summary]", body: summary, score: 0, depth: 0, isSummary: true }];
      if (sizeNow() <= budget) {
        return { postBody, parentChain, comments, compressed: true };
      }
    }
  }

  // L4: hard truncate comment list. Keep cumulative size under remaining budget.
  const remaining = budget - postBody.length - parentChain.reduce((a, c) => a + (c.body || "").length, 0);
  const trimmed = [];
  let used = 0;
  for (const c of comments) {
    const len = (c.body || "").length;
    if (used + len > remaining) {
      const room = Math.max(0, remaining - used);
      if (room > 50) {
        trimmed.push({ ...c, body: truncate(c.body || "", room) });
      }
      break;
    }
    trimmed.push(c);
    used += len;
  }
  return { postBody, parentChain, comments: trimmed, compressed: true };
}

function deepStrip(c) {
  return {
    ...c,
    body: stripMarkdown(c.body || c.text || ""),
    replies: Array.isArray(c.replies) ? c.replies.map(deepStrip) : [],
  };
}
