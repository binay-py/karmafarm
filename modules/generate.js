// ===== Generate module =====
// LLM-driven content production: prompt assembly, generation handlers,
// result parsing, and the persona suggester. Depends on:
//   ai.js       — llmCall, pickProviderForTask
//   memory.js   — sub profiles (sub-driven; populated by sub-study.js)
//   reddit.js   — hot posts, viral block, top comments, rules, promo regex

import {
  llmCall,
  pickProviderForTask,
} from "./ai.js";

import { getSubProfile } from "./memory.js";

import {
  fetchSubredditPosts,
  fetchPost,
  sampleCommentsByScore,
} from "./reddit-api.js";

import { compressThread } from "./thread-compress.js";

import { loadPersonas } from "./persona-store.js";

// Parse the post id from a Reddit URL: /r/<sub>/comments/<id>/<slug>/...
function extractPostIdFromUrl(url) {
  const m = String(url || "").match(/\/comments\/([a-z0-9]+)/i);
  return m ? m[1] : null;
}

/** Render a compressThread() result as a labeled prompt block. The block
 *  is positioned in the prompt with priority over the popup-supplied topic
 *  blob ("FRESH THREAD — overrides anything else") so the LLM uses this
 *  canonical context rather than whatever content.js scraped earlier. */
function formatLiveThreadBlock(compressed, postTitle) {
  if (!compressed) return "";
  const { postBody, parentChain, comments } = compressed;
  const lines = ["=== FRESH THREAD (canonical — overrides earlier post context) ==="];
  if (postTitle) lines.push(`POST: "${postTitle}"`);
  if (postBody) lines.push("BODY:\n" + postBody);
  if (parentChain && parentChain.length) {
    lines.push("\nPARENT CHAIN (your reply targets the deepest item):");
    parentChain.forEach((c) => {
      lines.push(`  u/${c.author || "user"} (${c.score || 0}↑): ${c.body || ""}`);
    });
  }
  if (comments && comments.length) {
    lines.push("\nTHREAD COMMENTS:");
    comments.forEach((c) => {
      const indent = "  ".repeat(Math.min(4, c.depth || 0));
      lines.push(`${indent}u/${c.author || "user"} (${c.score || 0}↑): ${c.body || ""}`);
    });
  }
  lines.push("=== END FRESH THREAD ===");
  return lines.join("\n");
}

import {
  fetchHotPosts,
  handleGetSubredditRules,
} from "./reddit.js";


// ============================================================
// Universal prompt builder — one shape for every mode.
//
// TARGET + VOICE SAMPLES + INTENT + format hint. That's it. The 3 sample
// comments carry voice via imitation; the format hint shapes output; the
// intent line tells the model what to aim at. No persona block, no tone
// block, no reaction block, no anti-AI rule list — the samples either
// produce a real Reddit comment or they don't, and the user decides.
// ============================================================

// Universal AI tells — patterns that leak "an LLM wrote this" on Reddit
// regardless of persona, sub, or intent. Kept as an in-prompt block (not
// per-persona rules) because they're not voice-dependent: no real Reddit
// commenter has " - " mid-sentence in their style, and no persona benefits
// from a "Honestly,"-led reply. Listed by category, not as commands ("avoid
// X" rather than "do not X") because negative instructions in commanding
// voice push the model to acknowledge them ("I'll avoid starting with
// Honestly") which then leaks into output.
const AVOID_BLOCK =
  "AVOID (universal AI tells — these patterns out the comment as LLM-written even when the rest reads natural):\n" +
  "- starting the reply with \"Honestly,\" or \"Honestly\" as the first word. Mid-sentence is fine.\n" +
  "- the hyphen character \"-\" used as punctuation between clauses, in ANY form: \" - \" (with spaces), \"-\" (no spaces), or at the start/end of a clause. Real Reddit users use a period, comma, or just a new sentence. Compound words like \"well-known\", \"long-term\", \"self-promotion\" are the ONLY allowed use of \"-\" — if it's not joining two words into one term, don't use it.\n" +
  "- em-dashes (—). Real Reddit users on phones don't type those.\n" +
  "- polished, essay-style writing: clean grammar end to end, every sentence complete, formal connectors like \"Furthermore\", \"Additionally\", \"Moreover\", \"In conclusion\", \"That said,\". Real Reddit comments are messier — sentence fragments, lowercase starts, dropped articles, run-on thoughts, casual swears where the samples have them. Match the samples; when in doubt, less polish.";

// Comment/reply-only length anchor. Posts don't get a length rule because
// the persona samples are comments — anchoring post length to sample length
// produces 50-word "posts" on a sub where real posts run 150-300 words. For
// posts the sub-memory block carries length conventions implicitly via the
// "what works for posts" patterns, and the model picks an appropriate shape.
const REPLY_LENGTH_AVOID =
  "- replies longer than the samples. If the samples average 30 words, a 100-word reply is too long. Default to a 1-3 sentence reaction; only go longer if the target genuinely needs more (a question that requires explanation, a story being responded to in kind).";

// Per-mode tail. Everything else in the prompt is identical across modes.
//
// Each hint is a POSITIVE FORMAT EXAMPLE, not an instruction. Telling an LLM
// "give me 3 numbered drafts" reads as a request and the model wraps with
// "Here are three options:" out of helpfulness. Showing the literal shape
// suppresses the preamble — the model fills in the template rather than
// responding conversationally.
const FORMAT_HINTS = {
  comment:
    "Three drafts in the voice of the samples. Match this shape exactly:\n1. <draft>\n2. <draft>\n3. <draft>",
  reply:
    "Three drafts in the voice of the samples. Match this shape exactly:\n1. <draft>\n2. <draft>\n3. <draft>",
  post: "One Reddit post body in the voice of the samples. The next character starts the post.",
  fullpost:
    "One Reddit post in the voice of the samples. Match this shape exactly:\nTITLE: <title>\nFLAIR: <flair>\nBODY: <body>",
};

function wordCount(s) {
  return String(s || "").trim().split(/\s+/).filter(Boolean).length;
}

function formatSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return "(no samples — persona has no voice anchor; output may drift toward AI default)";
  }
  return samples
    .map((s, i) => {
      // Each sample can be a plain string (legacy) or { text, score } (new).
      const text = typeof s === "string" ? s : String(s?.text || "");
      const score = typeof s === "object" && Number.isFinite(s?.score) ? s.score : null;
      const meta = score != null ? `[${score}↑ · ${wordCount(text)}w]` : `[${wordCount(text)}w]`;
      return `${i + 1}. ${meta}\n${text}`;
    })
    .join("\n\n");
}

// Pitch-style shape hints. Each is a short positive description of HOW the
// project should be mentioned — surfaced only when a project is in the
// prompt. The user picks this in the popup.
const PITCH_STYLE_SHAPES = {
  subtle:
    "Mention the project ONCE casually, mid-comment, as something you built. No URL.",
  story:
    "Tell a short first-person story where the project is the outcome. The name appears once near the end. URL only if it reads natural.",
  direct:
    "Pitch directly. State what the project does in one line, then put the URL on its own line at the end.",
  question:
    "Ask a genuine question about the OP's situation. Mention the project as the reason you're asking, not as a pitch.",
};

function intentLine(intent, project, promoStyle) {
  if (intent === "promote") {
    const styleShape = PITCH_STYLE_SHAPES[promoStyle] || PITCH_STYLE_SHAPES.subtle;
    const projectName = project?.name ? `"${project.name}"` : "the PROJECT below";
    return `INTENT: promote. Mention ${projectName} naturally in the reply. ${styleShape} The comment must still read as a real reply, not a copy-paste pitch.`;
  }
  if (intent === "ask") {
    return "INTENT: ask a real question that pushes the discussion forward.";
  }
  return "INTENT: react authentically. No agenda, just a Reddit comment.";
}

// Render the full project context. The UI captures six fields (name, pitch,
// url, audience, doList, dontList) but the prior version of this block only
// emitted three — the audience + do/don't directives that the user typed
// into Settings were stored, displayed back to them, and silently dropped
// before the LLM call. That made the do/don't editor feel like theatre.
// All six fields now flow through; the LLM gets the same picture of the
// project that the user thinks it has.
function formatProjectBlock(project) {
  if (!project || !project.pitch) return "";
  const lines = ["PROJECT (what you built, mention naturally in the reply):"];
  if (project.name) lines.push(`Name: ${project.name}`);
  lines.push(`Pitch: ${String(project.pitch).slice(0, 400)}`);
  if (project.url) lines.push(`URL: ${project.url}`);
  if (project.audience) lines.push(`Audience: ${String(project.audience).slice(0, 200)}`);
  const doList = Array.isArray(project.doList)
    ? project.doList.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 6)
    : [];
  const dontList = Array.isArray(project.dontList)
    ? project.dontList.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 6)
    : [];
  if (doList.length) {
    lines.push("Always do:");
    doList.forEach((d) => lines.push(`- ${d}`));
  }
  if (dontList.length) {
    lines.push("Never do:");
    dontList.forEach((d) => lines.push(`- ${d}`));
  }
  return lines.join("\n");
}

// Sub fingerprint — rendered only for post-side modes. The persona samples
// teach voice via comment imitation, but they don't teach what a POST on
// this sub looks like (length, structure, opener conventions). The sub
// profile fills that gap. Comment / reply modes don't get this block: the
// thread itself is the context, and the samples are already same-shape
// (comment → comment), so injecting fingerprint there is noise.
function formatSubMemoryBlock(subKey, subProfile) {
  if (!subProfile) return "";
  const ws = subProfile.writingStyle || {};
  const worksList = (subProfile.whatWorksForPosts || []).slice(0, 4).map((w) => w.pattern).filter(Boolean);
  const openers = (subProfile.openerPatterns || []).slice(0, 4);
  const lines = [];
  if (Array.isArray(ws.tone) && ws.tone.length) lines.push(`Tone: ${ws.tone.join(", ")}`);
  if (ws.voice) lines.push(`Voice: ${ws.voice}`);
  if (worksList.length) lines.push(`What works for posts: ${worksList.join(" · ")}`);
  if (openers.length) lines.push(`Common openers: ${openers.join(", ")}`);
  if (lines.length === 0) return "";
  return [
    `SUB POST CONVENTIONS (how upvoted posts on r/${subKey} are structured — match these for length, tone, opener style):`,
    ...lines,
  ].join("\n");
}

/**
 * Build the universal prompt.
 *
 * @param {object}   opts
 * @param {string}   opts.mode             - comment | reply | post | fullpost
 * @param {string}   opts.target           - the formatted target block (post body + optional parent chain, OR user's topic for post-side modes)
 * @param {Array}    opts.samples          - persona samples: string[] or {text,score}[]
 * @param {string}   opts.intent           - 'react' | 'ask' | 'promote'
 * @param {string}   [opts.userIntent]     - free-form user nudge ("make it shorter")
 * @param {string}   [opts.availableFlairs] - for fullpost mode only
 * @param {string}   [opts.subRules]       - sub rules summary (fullpost / promote mode)
 * @param {object}   [opts.project]        - { name, pitch, url } — surfaced only when intent === 'promote'
 * @param {string}   [opts.promoStyle]     - pitch style: 'subtle' | 'story' | 'direct' | 'question'
 * @param {string}   [opts.subKey]         - lowercase sub name (used in sub-memory block header)
 * @param {object}   [opts.subMemory]      - sub profile for post-side modes — provides post-structure anchor since samples are comments, not posts
 */
export function buildPrompt({
  mode,
  target,
  samples,
  intent,
  userIntent,
  availableFlairs,
  subRules,
  project,
  promoStyle,
  subKey,
  subMemory,
}) {
  const sections = [
    "TARGET:",
    String(target || "").trim() || "(no target — generic Reddit comment)",
    "",
    "VOICE SAMPLES (real upvoted Reddit comments — imitate sentence shape, slang, casing, length, punctuation):",
    formatSamples(samples),
  ];

  // Post-side modes get sub-fingerprint context. Samples are comments;
  // the sub-memory block fills in what posts on this sub look like.
  if ((mode === "post" || mode === "fullpost") && subMemory) {
    const block = formatSubMemoryBlock(subKey || "this sub", subMemory);
    if (block) sections.push("", block);
  }

  if (intent === "promote" && project?.pitch) {
    sections.push("", formatProjectBlock(project));
  }

  sections.push("", intentLine(intent, project, promoStyle));

  if (userIntent && String(userIntent).trim()) {
    sections.push("", `USER NOTE: ${String(userIntent).trim()}`);
  }

  if (subRules && String(subRules).trim()) {
    sections.push("", "SUB RULES (don't violate):", String(subRules).trim());
  }

  if (mode === "fullpost" && availableFlairs && String(availableFlairs).trim()) {
    sections.push("", `AVAILABLE FLAIRS: ${availableFlairs}. Pick exactly one or write "None".`);
  }

  // Comment/reply gets the AVOID block + the length rule; posts get the
  // AVOID block alone (length anchors against comment-shaped samples,
  // which produces unnaturally short posts on subs where real posts run
  // 150-300 words).
  const isCommentSide = mode === "comment" || mode === "reply";
  sections.push("", isCommentSide ? `${AVOID_BLOCK}\n${REPLY_LENGTH_AVOID}` : AVOID_BLOCK);
  sections.push("", FORMAT_HINTS[mode] || FORMAT_HINTS.comment);

  return sections.join("\n");
}


// ============================================================
// Result parser — splits LLM output into an array per mode
// ============================================================

export function parseResults(raw, mode) {
  if (mode === "fullpost") {
    const titleMatch = raw.match(/TITLE:\s*(.+)/i);
    const flairMatch = raw.match(/FLAIR:\s*(.+)/i);
    const bodyMatch = raw.match(/BODY:\s*([\s\S]+)/i);

    const title = titleMatch ? titleMatch[1].trim() : "";
    const flair = flairMatch ? flairMatch[1].trim() : "None";
    const body = bodyMatch ? bodyMatch[1].trim() : raw.trim();

    return [{ title, flair, body, _isFullPost: true }];
  }

  if (mode === "post") {
    return [raw.trim()];
  }

  // Split by numbered lines (1. / 2. / 3.) — keeps multi-line items together
  const numbered = raw.split(/\n(?=\d+[\.\)]\s)/);
  const items = numbered
    .map((chunk) => chunk.replace(/^\d+[\.\)]\s*/, "").trim())
    .filter((l) => l.length > 0);

  if (items.length >= 2 && items.length <= 8) return items;

  // Fallback: split by newline for simple single-line results
  const lines = raw
    .split("\n")
    .map((l) => l.replace(/^\d+[\.\)]\s*/, "").trim())
    .filter((l) => l.length > 0);

  return lines.length > 0 ? lines : [raw.trim()];
}

// ============================================================
// Main generate handler — orchestrates prompt + LLM + memory write
// ============================================================

export async function handleGenerate({
  subreddit, topic, mode, personaId,
  // From the UI: 'react' (default) | 'ask' | 'promote'. Anything else
  // (or omitted) is normalized to 'react' at the call site.
  intent,
  // Optional free-form user refinement ("make it shorter").
  userIntent,
  // Promote project context — projectId resolves to a project record; the
  // pitch + URL get threaded into the prompt so the model has something
  // concrete to mention (vs. just an anchor phrase with no project).
  projectId,
  // Pitch style picked in the UI: 'subtle' | 'story' | 'direct' | 'question'.
  // Shapes HOW the project is mentioned, not whether.
  promoStyle,
  // Reddit thread context for comment / reply modes.
  threadPost,
  // Structured reply context — { author, body } when replying to a specific
  // comment. Other comments are NOT injected as "background" anymore; we
  // only feed the model the post body + the parent chain it's actually
  // replying into.
  replyTarget, parentChainBlock,
}) {
  try {
    const activeCfg = await pickProviderForTask("generate");
    if (!activeCfg) {
      return { error: "No AI provider configured. Open Settings and add an API key." };
    }

    // Persona = name + sub + 3 raw sample comments. The samples ARE the
    // voice — no description, no quirks, no voice block, no styles array.
    if (!personaId) {
      return { error: "Pick a persona before generating.", noPersona: true };
    }
    const personas = await loadPersonas();
    const persona = personas.find((p) => p.id === personaId) || null;
    if (!persona) {
      return {
        error: "Selected persona not found. Pick another or regenerate suggestions.",
        noPersona: true,
      };
    }

    // Resolve intent. 'react' is the safe default for any unknown value.
    const resolvedIntent =
      intent === "ask" || intent === "promote" || intent === "react"
        ? intent
        : "react";

    // Load project for promote intent. The pitch + URL get rendered into
    // the prompt so the model has concrete content to mention naturally.
    let project = null;
    if (resolvedIntent === "promote") {
      const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get([
        "projects",
        "activeProjectId",
      ]);
      project = projectId ? projects[projectId] : activeProjectId ? projects[activeProjectId] : null;
      if (!project || !project.pitch) {
        return { error: "No project configured. Set up Your Project in Settings first." };
      }
    }

    // ===== Build the TARGET block =====
    //
    // comment/reply: live post body (+ parent chain if replying)
    // post/fullpost: the user's idea / topic
    const isCommentSide = mode === "comment" || mode === "reply";
    let target = "";
    if (isCommentSide && threadPost?.url) {
      try {
        const postId = extractPostIdFromUrl(threadPost.url);
        const subKey = (subreddit || "").replace(/^r\//, "").toLowerCase();
        if (postId && subKey) {
          const { post, comments } = await fetchPost(subKey, postId);
          const compressed = await compressThread({
            postBody: post?.selftext || "",
            parentChain: [],
            // For mode==="comment" we deliberately drop the comments list —
            // the user is replying to the POST, not to commenters. The
            // 25-comments-as-background block was the leak that made past
            // generations react to commenters instead of the post.
            comments: mode === "reply" ? comments || [] : [],
          });
          target = formatLiveThreadBlock(compressed, post?.title || threadPost.title || "");
        }
      } catch (e) {
        console.warn("[generate] live thread fetch failed:", e?.message || e);
      }
    }
    if (!target) {
      // Fall back to whatever the popup gave us (topic blob from content.js
      // for comment-side; user's idea for post-side).
      target = String(topic || "").trim();
    }
    if (mode === "reply" && replyTarget?.body) {
      const author = replyTarget.author ? `u/${replyTarget.author}` : "user";
      target +=
        `\n\nTHE COMMENT YOU'RE REPLYING TO (${author}):\n` + String(replyTarget.body || "").trim();
    } else if (mode === "reply" && parentChainBlock) {
      target += "\n\n" + String(parentChainBlock).trim();
    }

    // ===== Optional fullpost extras (flairs + sub rules) =====
    let availableFlairs = "";
    let subRules = "";
    if (mode === "fullpost") {
      // The popup passes "[AVAILABLE FLAIRS]: ..." inside `topic` for legacy
      // builds; pull it out if present so the new builder sees a clean topic.
      const flairsMatch = String(topic || "").match(/\[AVAILABLE FLAIRS\]:\s*(.+)/);
      if (flairsMatch) availableFlairs = flairsMatch[1].trim();
      try {
        const rulesRes = await handleGetSubredditRules({ subreddit });
        if (rulesRes?.success && Array.isArray(rulesRes.rules)) {
          subRules = rulesRes.rules
            .slice(0, 6)
            .map((r) => `• ${r.shortName || r.kind || "rule"}: ${(r.description || "").slice(0, 160)}`)
            .join("\n");
        }
      } catch (_) {
        /* sub rules are best-effort */
      }
    }

    // ===== Sub memory for post-side modes =====
    //
    // Persona samples are COMMENTS, not posts. For post/fullpost they teach
    // voice but not post structure (length, opener style, what works on this
    // sub). The sub profile from sub-study fills that gap. Best-effort: if
    // the sub hasn't been studied yet, formatSubMemoryBlock returns "" and
    // the prompt omits the block — no placeholder, no degraded output.
    let subMemory = null;
    const subKey = (subreddit || "").replace(/^r\//, "").toLowerCase();
    if ((mode === "post" || mode === "fullpost") && subKey) {
      try { subMemory = await getSubProfile(subKey); } catch (_) { /* best-effort */ }
    }

    // ===== Build the prompt =====
    //
    // No relevance gate. If the user opted into promote, they meant it —
    // the system doesn't second-guess their choice. The PROJECT block
    // (pitch + URL) + pitch-style shape is in the prompt; the model uses
    // them to write a natural mention. The user is the final filter on
    // whether the resulting draft is fit to post.
    const prompt = buildPrompt({
      mode,
      target,
      samples: persona.samples,
      intent: resolvedIntent,
      userIntent,
      availableFlairs,
      subRules,
      project: resolvedIntent === "promote" ? project : null,
      promoStyle: resolvedIntent === "promote" ? promoStyle : undefined,
      subKey,
      subMemory,
    });

    const raw = await llmCall(prompt);
    const results = parseResults(raw, mode);

    return { results };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ============================================================
// Post ideas suggester — surfaces clickable idea hooks for the user
// when they land on a subreddit page with nothing typed yet. Combines
// the sub's studied memory (how good posts on this sub look) with 3
// current hot titles (what's trending right now). Cached per sub.
// ============================================================

const POST_IDEAS_CACHE_KEY = "postIdeasCache";
const POST_IDEAS_TTL_MS = 15 * 60 * 1000;  // 15 minutes

export async function handlePostIdeas({ subreddit, force }) {
  if (!(await pickProviderForTask("generate"))) {
    return { ok: false, error: "Add an AI provider first." };
  }
  const key = (subreddit || "").replace(/^r\//, "").toLowerCase();
  if (!key) return { ok: false, error: "No subreddit." };

  // Cache lookup — skip when force=true (user explicitly hit refresh).
  if (!force) {
    try {
      const { [POST_IDEAS_CACHE_KEY]: cache = {} } = await chrome.storage.local.get(POST_IDEAS_CACHE_KEY);
      const hit = cache[key];
      if (hit && hit.ts && (Date.now() - hit.ts) < POST_IDEAS_TTL_MS && Array.isArray(hit.ideas) && hit.ideas.length) {
        return { ok: true, ideas: hit.ideas, cached: true };
      }
    } catch (_) { /* fall through to fresh fetch */ }
  }

  // Read sub memory for voice/style anchoring + fetch 3 hot post titles
  // for current zeitgeist signal. Both are best-effort.
  let subProfile = null;
  try { subProfile = await getSubProfile(key); } catch (_) {}

  let hotTitles = [];
  try {
    const hot = await fetchHotPosts(subreddit);
    hotTitles = (hot || []).slice(0, 3).map((p) => ({
      title: String(p.title || "").slice(0, 200),
      score: p.score || 0,
    }));
  } catch (_) {}

  // Build the prompt. Sub fingerprint gives the LLM what works structurally;
  // hot titles give it what's hot right now. Output is 5 concrete post-idea
  // hooks the user can click to seed the topic textarea.
  const ws = subProfile?.writingStyle || {};
  const worksList = (subProfile?.whatWorksForPosts || []).slice(0, 4).map((w) => w.pattern).filter(Boolean);
  const openers = (subProfile?.openerPatterns || []).slice(0, 4);

  const fingerprintLines = [
    ws.tone?.length ? `Tone of r/${key}: ${ws.tone.join(", ")}` : "",
    ws.voice ? `Voice: ${ws.voice}` : "",
    worksList.length ? `What works for posts: ${worksList.join(" · ")}` : "",
    openers.length ? `Common openers: ${openers.join(", ")}` : "",
  ].filter(Boolean).join("\n") || "(no prior study of this sub — infer from hot titles only)";

  const hotTitlesBlock = hotTitles.length
    ? hotTitles.map((p, i) => `  ${i + 1}. (${p.score}↑) ${p.title}`).join("\n")
    : "(no hot posts available)";

  const prompt = [
    `You suggest 5 distinct POST IDEA HOOKS for someone about to write a new post on r/${key}.`,
    ``,
    `SUB CONTEXT:`,
    fingerprintLines,
    ``,
    `CURRENTLY HOT ON r/${key}:`,
    hotTitlesBlock,
    ``,
    `TASK:`,
    `- Output 5 idea hooks the user could write a post around. Each should be a SPECIFIC angle, not a topic category.`,
    `- Each idea must feel different — span hot takes, asks-for-advice, share-an-experience, hot news reactions, useful tutorials, etc.`,
    `- Match the sub's voice/tone. If the sub is casual/snarky, ideas should sound casual/snarky.`,
    `- "title" reads like a real reddit title (lowercase ok, fragments ok, questions ok, ~5-12 words).`,
    `- "angle" is a one-sentence note about WHAT the user would say in the post body.`,
    ``,
    `Output JSON array, EXACTLY 5 items:`,
    `[`,
    `  { "title": "string", "angle": "string" },`,
    `  ...`,
    `]`,
    `No prose, no markdown fences. Just the JSON array.`,
  ].join("\n");

  let raw;
  try {
    raw = await llmCall(prompt);
  } catch (e) {
    return { ok: false, error: "LLM call failed: " + (e?.message || e) };
  }

  let parsed = null;
  try {
    let s = String(raw).trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    const first = s.indexOf("[");
    const last = s.lastIndexOf("]");
    if (first !== -1 && last > first) {
      parsed = JSON.parse(s.slice(first, last + 1));
    }
  } catch (_) { parsed = null; }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: "Couldn't parse LLM idea list." };
  }

  const ideas = parsed
    .filter((it) => it && typeof it.title === "string" && it.title.trim().length > 0)
    .map((it) => ({
      title: String(it.title).slice(0, 240).trim(),
      angle: String(it.angle || "").slice(0, 320).trim(),
    }))
    .slice(0, 5);

  if (ideas.length === 0) {
    return { ok: false, error: "LLM returned an empty idea list." };
  }

  // Cache for 15 min so re-opens don't refetch.
  try {
    const { [POST_IDEAS_CACHE_KEY]: cache = {} } = await chrome.storage.local.get(POST_IDEAS_CACHE_KEY);
    cache[key] = { ideas, ts: Date.now() };
    await chrome.storage.local.set({ [POST_IDEAS_CACHE_KEY]: cache });
  } catch (_) {}

  return { ok: true, ideas, cached: false };
}

// ============================================================
// Persona suggester — one LLM call, real Reddit comments in, voices out.
//
// Pulls the top posts from the target sub, samples their comments into a
// small pool, then asks the LLM ONCE to cluster the pool into 3-5 voices
// where each voice carries 3 verbatim sample comments. The samples ARE
// the persona — no description, no voice block, no quirks. The model is
// told what to skip in-prompt (no regex pre-filter, no coherence pass).
// User curates by saving the voices they want.
// ============================================================

/**
 * Suggest personas for the current subreddit.
 *
 * @param {object}   opts
 * @param {string}   opts.currentSub - subreddit name (with or without r/)
 * @returns {Promise<{ ok: boolean, personas?: Array, sub?: string, error?: string }>}
 */
export async function handlePersonasSuggestFromMemory({ currentSub } = {}) {
  if (!(await pickProviderForTask("generate"))) {
    return { ok: false, error: "Add an AI provider first." };
  }

  const sub = (currentSub || "").replace(/^r\//, "").toLowerCase();
  if (!sub) {
    return { ok: false, error: "No subreddit context. Visit a Reddit sub or thread first." };
  }

  // Pull top posts from this week and mine their comments. 3 posts × ~10
  // comments = ~30 candidate voices in the pool. Enough range for the LLM
  // to see distinct registers without spending a huge prompt.
  let topPosts;
  try {
    topPosts = await fetchSubredditPosts(sub, { sort: "top", limit: 6, timeFilter: "week" });
  } catch (e) {
    return { ok: false, error: `Couldn't fetch posts for r/${sub}: ${e?.message || e}` };
  }
  if (!topPosts?.length) {
    return { ok: false, error: `r/${sub} returned no posts to mine.` };
  }

  const pool = [];
  for (const p of topPosts.slice(0, 3)) {
    try {
      const { comments } = await fetchPost(sub, p.postId);
      const sampled = sampleCommentsByScore(comments || [], { hi: 4, mid: 3, lo: 3 });
      for (const c of sampled) {
        const body = String(c.body || "").trim();
        // 12-600 char window: cuts placeholder strings, one-word junk, and
        // outlier essays. Everything else flows through raw so the LLM
        // sees the actual texture (lowercase, missing periods, typos).
        if (body.length < 12 || body.length > 600) continue;
        pool.push({ author: c.author || "?", score: c.score || 0, body });
      }
    } catch (e) {
      console.warn("[suggest] fetchPost failed:", e?.message || e);
    }
  }

  if (pool.length === 0) {
    return { ok: false, error: `Couldn't mine usable comments from r/${sub}.` };
  }

  // One LLM call. The model clusters + selects + names in one shot. No
  // synthesis, no description writing — it only picks verbatim samples
  // from the pool we hand it.
  const commentLines = pool
    .map(
      (c, i) =>
        `[${i + 1}] (${c.score}↑ u/${c.author}) ${c.body.replace(/\s+/g, " ").slice(0, 500)}`
    )
    .join("\n");

  const prompt = [
    `You're looking at top comments from r/${sub}.`,
    ``,
    `Group them into 3 to 5 distinct VOICES — clusters of comments that sound like the same person typing.`,
    ``,
    `Each voice gets:`,
    `- a name (2-4 words, max 28 chars, lowercase ok). The name should make the voice INSTANTLY recognizable in a dropdown — combine role/stance + tone so the user can pick the right one without re-reading the samples.`,
    `   GOOD names: "warm advisor", "snarky founder", "tech feedback giver", "encouraging lurker", "blunt builder", "thoughtful skeptic", "indie hacker rant", "earnest beginner"`,
    `   BAD names: "cheer", "brain", "dev", "fan", "vibe", "talker" (one-word, obscured, the user can't tell what they mean)`,
    `- exactly 3 sample comments copied VERBATIM from the list below — no edits, no normalization, no rewrites, keep typos and casing and missing periods and fragments`,
    ``,
    `Voices should sound like real Redditors typing fast on phones. SKIP comments that smell like AI even if they got upvotes — once you pick them as samples, every future reply that uses this persona inherits their tells. SKIP from the pool:`,
    `- placeholder text like [removed] / [deleted] / "[…]"`,
    `- AutoModerator and bot accounts`,
    `- one-word reactions ("this", "yes", "lol", "facts")`,
    `- mod stickied / announcement-style comments`,
    `- comments containing em-dashes (—) — real Reddit users on phones don't type those; an em-dash is the strongest AI tell on the platform`,
    `- comments using " - " (space hyphen space) between clauses as if it were a dash. Compound words like "well-known" are fine; mid-sentence " - " is not`,
    `- any comment that STARTS with "Honestly," or "Honestly" as its first word. This is the strongest AI-comment opener on Reddit in 2026 — picking even one sample that leads with it teaches every reply this persona ever drafts to do the same. The word "honestly" mid-sentence is fine; only the OPENER position is poisoned.`,
    `- comments using these canonical AI-on-Reddit openers / phrasings: "lurking on this subreddit", "long time lurker", "labor of love", "been a journey", "made me smile", "this made me close my laptop", "game-changer", "amazing community", "thanks for sharing"`,
    `- comments that read like polished marketing copy or LinkedIn posts (full sentences, smooth transitions, no fragments, no typos, perfect capitalization). Real Redditors typing fast leave artifacts.`,
    ``,
    `Prefer short, rough, human-typed comments over long polished ones — the rougher they are, the more imitable they are by the downstream model. Typos, lowercase starts, missing periods, mid-thought cutoffs are all GREEN flags.`,
    ``,
    `COMMENTS:`,
    commentLines,
    ``,
    `Output a JSON object matching this shape exactly: { "personas": [ ... 3-5 voices ... ] }.`,
    `Each persona has: name (string) and samples (array of exactly 3 verbatim strings from the COMMENTS list above).`,
    `Output JSON only, no prose, no markdown fences.`,
  ].join("\n");

  // json_object mode → Groq does token-level validity enforcement so the
  // model cannot emit invalid JSON. Reddit markdown escapes like \-
  // (escaped list-item dashes from sample comments) get encoded as \\-
  // automatically — that's the bug we're killing here. json_schema would
  // also pin the shape, but Llama 3.3 70B on Groq doesn't support it
  // (only the smaller json_object mode). Schema validity is enforced by
  // the prompt's positive shape example instead.
  const responseFormat = { type: "json_object" };

  let raw;
  try {
    raw = await llmCall(prompt, { responseFormat });
  } catch (e) {
    return { ok: false, error: "LLM call failed: " + (e?.message || e) };
  }

  let parsed = null;
  try {
    // Strict mode guarantees valid JSON, but we still tolerate a stray
    // markdown fence if a non-Groq provider doesn't honor the schema.
    let s = String(raw).trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    parsed = JSON.parse(s);
  } catch (e) {
    return {
      ok: false,
      error: "Couldn't parse LLM response as JSON: " + (e?.message || e),
    };
  }

  // Unwrap { personas: [...] } → [...]. Tolerate a bare array in case a
  // non-strict provider returned the old shape.
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.personas)
      ? parsed.personas
      : null;

  if (!Array.isArray(list)) {
    return { ok: false, error: "LLM response missing 'personas' array." };
  }
  parsed = list;

  // Shape into the persona schema. The user is the final filter — anything
  // that survives the LLM's clustering is offered for saving; the user
  // picks the ones they want. No regex post-validation.
  const personas = parsed
    .map((p) => {
      const name = String(p?.name || "").trim().slice(0, 30);
      const samples = Array.isArray(p?.samples)
        ? p.samples.map((s) => String(s || "").trim()).filter((s) => s.length >= 8)
        : [];
      return { name, sub, samples };
    })
    .filter((p) => p.name && p.samples.length >= 1)
    .slice(0, 6);

  return { ok: true, personas, sub };
}
