// ===== Sub-study pipeline =====
// Replaces the old user-output-distillation. Source of truth flips to
// the subreddit itself: fetch top posts + their top comments, sample by
// score (high/middle/low) so the LLM learns whatWorks, baseline voice,
// and taboos from real community signals — not from the user's own
// past generations.
//
// Flow:
//   1. fetch top 10 hot posts of the sub
//   2. for each: fetch full thread, diversity-sample comments
//   3. compress oversized bundles via thread-compress
//   4. build study prompt with HIGH/MIDDLE/LOW labels
//   5. llmCall → parse JSON → merge with existing profile
//   6. save subProfiles[sub] with lastStudiedAt timestamp
//
// Concurrency: lock subProfiles[sub].studyingAt to prevent two studies
// of the same sub firing in parallel. Cleared on success or 5-min expiry.

import { fetchSubredditPosts, fetchPost, sampleCommentsByScore, fetchSubredditRules } from "./reddit-api.js";
import { compressThread, stripMarkdown, COMPRESS_THRESHOLD_CHARS } from "./thread-compress.js";
import { llmCall } from "./ai.js";
import { parseDistillationJson, mergeProfiles, emptyProfile } from "./memory.js";

const SUB_PROFILES_KEY = "subProfiles";
const POSTS_TO_STUDY = 10;
const COMMENT_BODY_CAP = 240;  // per-comment char cap in the study prompt

/** Run a sub-study: fetch posts + comments → distill via LLM → save profile.
 *  Returns the merged profile, or null on failure. Honors single-flight
 *  lock to prevent concurrent studies of the same sub. */
export async function studySub(sub) {
  const key = (sub || "").replace(/^r\//, "").toLowerCase();
  if (!key) return { ok: false, error: "no sub key" };
  console.log("[sub-study] start", key);

  // Acquire single-flight lock.
  const { subProfiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  const prior = subProfiles[key] || emptyProfile(key);
  subProfiles[key] = { ...prior, studyingAt: Date.now() };
  await chrome.storage.local.set({ [SUB_PROFILES_KEY]: subProfiles });

  try {
    // Step 1: fetch hot post listings.
    let listings;
    try {
      listings = await fetchSubredditPosts(key, { sort: "hot", limit: POSTS_TO_STUDY });
      console.log("[sub-study] fetched", listings?.length || 0, "post listings for r/" + key);
    } catch (e) {
      console.warn("[sub-study] fetchSubredditPosts failed:", e?.message || e);
      await releaseLock(key, prior);
      return { ok: false, error: "Reddit fetch failed: " + (e?.message || e), profile: prior };
    }
    if (!listings || listings.length === 0) {
      await releaseLock(key, prior);
      return { ok: false, error: "Reddit returned 0 posts for r/" + key, profile: prior };
    }

    // Also fetch rules — they inform taboos.
    let rules = [];
    try { rules = await fetchSubredditRules(key); } catch (_) {}

    // Step 2: for each post, fetch full thread → diversity-sample comments.
    const studied = [];
    for (const listing of listings) {
      try {
        const { post, comments } = await fetchPost(key, listing.postId);
        const sampled = sampleCommentsByScore(comments);
        studied.push({ post, samples: sampled });
      } catch (e) {
        console.warn("[sub-study] post fetch failed:", listing.postId, e?.message);
      }
    }
    console.log("[sub-study] studied", studied.length, "posts (of", listings.length, ")");

    if (studied.length === 0) {
      await releaseLock(key, prior);
      return { ok: false, error: "All post fetches failed for r/" + key, profile: prior };
    }

    // Drop posts with no body AND no comments — they teach the LLM
    // nothing except wasted prompt tokens. Empty-title posts often have
    // their content in selftext, so we only filter when BOTH are gone.
    const meaningful = studied.filter((s) =>
      (s.post.selftext && s.post.selftext.trim().length > 20) ||
      (s.samples && s.samples.length > 0)
    );
    console.log("[sub-study] meaningful posts (with body or comments):", meaningful.length);

    // Bail honestly when the sub is too thin to teach anything. Better
    // to say "this sub doesn't have enough signal" than to ship a
    // profile of LLM-invented patterns.
    if (meaningful.length < 3) {
      await releaseLock(key, prior);
      return {
        ok: false,
        error: `r/${key} is too thin to study — only ${meaningful.length} post(s) had body or comments. Visit again when the sub has more activity, or this profile will be fabricated noise.`,
        profile: prior,
      };
    }

    // Step 3: build the study prompt + Step 4: LLM call.
    const prompt = buildStudyPrompt(key, meaningful, rules, prior);
    let raw;
    try {
      raw = await llmCall(prompt, { task: "distill" });
      console.log("[sub-study] llmCall succeeded,", String(raw).length, "chars");
    } catch (e) {
      console.warn("[sub-study] llmCall failed:", e?.message);
      await releaseLock(key, prior);
      return { ok: false, error: "LLM call failed: " + (e?.message || e), profile: prior };
    }

    // Step 5: parse + merge + save.
    const parsed = parseDistillationJson(raw);
    if (!parsed) {
      console.warn("[sub-study] could not parse LLM response");
      await releaseLock(key, prior);
      return { ok: false, error: "Couldn't parse LLM response as JSON", profile: prior };
    }

    const merged = mergeProfiles(prior, parsed, key);
    merged.lastStudiedAt = Date.now();
    merged.studyingAt = 0;
    merged.studiedPostCount = (prior.studiedPostCount || 0) + meaningful.length;

    const after = await chrome.storage.local.get(SUB_PROFILES_KEY);
    const profiles = after[SUB_PROFILES_KEY] || {};
    profiles[key] = merged;
    await chrome.storage.local.set({ [SUB_PROFILES_KEY]: profiles });
    console.log("[sub-study] saved profile for r/" + key + ", studiedPostCount=" + merged.studiedPostCount);
    return { ok: true, profile: merged };
  } catch (e) {
    console.warn("[sub-study] crashed:", e);
    await releaseLock(key, prior);
    return { ok: false, error: String(e?.message || e) };
  }
}

async function releaseLock(key, prior) {
  try {
    const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
    profiles[key] = { ...(profiles[key] || prior), studyingAt: 0 };
    await chrome.storage.local.set({ [SUB_PROFILES_KEY]: profiles });
  } catch (_) {}
}

// ===== Prompt builder =====

/** Compute a coarse confidence signal so the prompt can adapt to thin
 *  data instead of asking the LLM to fabricate. "rich" = at least 3
 *  posts have HIGH-bucket comments and 3 have LOW-bucket (real upvote
 *  spread). "tier" = some bucketing happened (n>=4 in at least one
 *  thread). "flat" = no spread — everything came back bucket=ALL. */
function classifySignal(studied) {
  const buckets = new Set();
  let postsWithLow = 0, postsWithHigh = 0;
  for (const s of studied) {
    for (const c of (s.samples || [])) {
      const b = (c.bucket || "ALL").toUpperCase();
      buckets.add(b);
    }
    const tiers = new Set((s.samples || []).map((c) => (c.bucket || "ALL").toUpperCase()));
    if (tiers.has("HIGH")) postsWithHigh++;
    if (tiers.has("LOW")) postsWithLow++;
  }
  if (postsWithHigh >= 3 && postsWithLow >= 3) return "rich";
  if (buckets.has("HIGH") || buckets.has("LOW")) return "tier";
  return "flat";
}

function buildStudyPrompt(sub, studied, rules, _priorProfile) {
  const signal = classifySignal(studied);
  const sections = [];

  sections.push(`STUDY THIS SUBREDDIT: r/${sub}`);
  sections.push("");
  sections.push(
    "You're learning how r/" + sub + " writes — Reddit is humans typing fast " +
    "on phones, NOT a corporate newsletter. The patterns you produce will " +
    "drive an LLM that generates replies on this sub, so they have to read " +
    "like real Reddit speech."
  );
  sections.push("");

  // Adapt the bucket framing to what the data actually shows. Telling
  // the LLM to "use HIGH for whatWorks" when no comment is bucketed
  // HIGH just invites fabrication.
  if (signal === "rich") {
    sections.push("Comments below are bucketed by score:");
    sections.push("  HIGH-SCORE = community rewarded these — patterns that LAND");
    sections.push("  MIDDLE     = baseline register — the sub's normal sound");
    sections.push("  LOW-SCORE  = community ignored or downvoted — patterns to AVOID");
    sections.push("Use HIGH for whatWorks; MIDDLE for tone/voice/length; LOW for communityTaboos.");
  } else if (signal === "tier") {
    sections.push("Comments below are bucketed by score where data allowed it.");
    sections.push("Threads are smaller — when bucket = ALL, treat that comment as MIDDLE.");
    sections.push("Use HIGH samples (when present) for whatWorks; LOW samples for whatFails;");
    sections.push("MIDDLE/ALL for the baseline voice.");
  } else {
    sections.push("Threads on r/" + sub + " are small — comments are NOT bucketed by upvote tier.");
    sections.push("Treat all samples as MIDDLE/baseline. Use them to capture how this sub WRITES");
    sections.push("(tone, voice, length, openers). Set whatWorks/whatFails confidence LOW —");
    sections.push("there's no upvote spread to learn from. DO NOT fabricate winning patterns.");
  }
  sections.push("");
  sections.push("ALL output must be grounded in the samples below. No invention.");
  sections.push("");

  // Compact rules block.
  if (rules && rules.length) {
    sections.push("=== r/" + sub + " RULES ===");
    rules.slice(0, 10).forEach((r, i) => {
      const flag = r.forbidsPromotion ? " ⚠" : "";
      sections.push(`${i + 1}. ${r.shortName || "Rule"}${flag} — ${(r.description || "").slice(0, 200)}`);
    });
    sections.push("=== END RULES ===");
    sections.push("");
  }

  // Posts + sampled comments.
  studied.forEach((entry, i) => {
    const { post, samples } = entry;
    sections.push(`=== POST ${i + 1}: [${post.score}↑·${post.numComments}c] "${post.title}" ===`);
    if (post.selftext) {
      sections.push("BODY: " + stripMarkdown(post.selftext).slice(0, 500));
    }
    sections.push("");
    (samples || []).forEach((c) => {
      const bucket = (c.bucket || "MID").padEnd(6, " ");
      const body = stripMarkdown(c.body || "").slice(0, COMMENT_BODY_CAP);
      sections.push(`  [${bucket} ${c.score}↑] u/${c.author}: ${body}`);
    });
    sections.push("");
  });

  // ===== Output schema with hard examples =====
  sections.push(">>> OUTPUT SCHEMA (JSON, no prose, no markdown fences) <<<");
  sections.push("");
  sections.push("Keys: writingStyle, whatWorksForPosts, whatFailsForPosts,");
  sections.push("      whatWorksForComments, whatFailsForComments,");
  sections.push("      openerPatterns, communityTaboos, confidence");
  sections.push("");
  sections.push("writingStyle: { tone: string[], voice: string,");
  sections.push("  lengthRange: { post: [min,max], comment: [min,max] },");
  sections.push("  formality: \"low\"|\"medium\"|\"high\" }");
  sections.push("");
  sections.push("tone[] RULES — these are STRICT:");
  sections.push("  GOOD tone words (1-2 words, REGISTER descriptors): \"blunt\", \"dry\", \"warm\",");
  sections.push("    \"sarcastic\", \"self-deprecating\", \"matter-of-fact\", \"hype\", \"deadpan\",");
  sections.push("    \"earnest\", \"snarky\", \"conversational\".");
  sections.push("  BAD tone words (these are TOPICS/CATEGORIES, NOT tone — REJECT them):");
  sections.push("    \"problem-focused\", \"debugging journey\", \"seeking feedback\", \"relatable\",");
  sections.push("    \"informative\", \"concrete data\", \"pain point\", \"educational\",");
  sections.push("    \"showcase\", \"venting\". If you reach for one of these, STOP and pick a");
  sections.push("    register word instead. Topic is what they SAY, tone is HOW they say it.");
  sections.push("");
  sections.push("voice: ONE sentence describing the sub's register. Reddit-flavored.");
  sections.push("  GOOD: \"first-person founder talk with light cursing and exact numbers\"");
  sections.push("  BAD:  \"professional and engaging\" (corporate; says nothing)");
  sections.push("");
  sections.push("BANNED diction (LinkedIn, not Reddit) — never appears in voice, taboos, or patterns:");
  sections.push("  leverage, synergy, ecosystem, comprehensive, robust, game-changer, paradigm,");
  sections.push("  passionate, charismatic, dynamic, innovative, savvy, seasoned, thought leader,");
  sections.push("  spearhead, deep dive, elevate, empower, curate, harness, \"passion for X\".");
  sections.push("");
  sections.push("lengthRange.comment: MUST be within [1,6] sentences. Reddit comments are short.");
  sections.push("lengthRange.post: realistic word counts, 50-600.");
  sections.push("");
  sections.push("whatWorksForPosts / whatWorksForComments: [{ pattern, confidence: 0..1 }]");
  sections.push("  Patterns must be CONCRETE behaviors a writer could DO.");
  sections.push("  GOOD: \"share your exact MRR number in the first sentence\"");
  sections.push("  GOOD: \"open with the specific failure mode, not the abstract topic\"");
  sections.push("  BAD:  \"be authentic\" (vague)  ·  \"engage with the community\" (corporate fluff)");
  sections.push("");
  sections.push("whatFailsForPosts / whatFailsForComments: [{ pattern, confidence }]");
  sections.push("  Same shape — the things the data shows DON'T land here.");
  sections.push("");
  sections.push("openerPatterns: string[] of REAL opener fragments observed in samples.");
  sections.push("  REJECT generic greetings: \"Hi\", \"Hello\", \"Hey\", \"Hey there\", \"Hi everyone\".");
  sections.push("  Those are LLM defaults, not Reddit voice. If you only see those, return [].");
  sections.push("  GOOD: \"so I built\", \"honestly\", \"not gonna lie\", \"quick question\", \"update on\".");
  sections.push("");
  sections.push("communityTaboos: string[] — explicit don'ts from rules + LOW-bucket patterns.");
  sections.push("");
  sections.push("confidence: \"high\" | \"medium\" | \"low\"  — your own honest read of how much");
  sections.push("  real signal these samples carry. Thin samples → \"low\". Don't inflate.");
  sections.push("");
  sections.push("COUNTS:");
  sections.push("- 3-6 items per whatWorks/whatFails (fewer if the data doesn't support 3).");
  sections.push("- 3-8 openers (or empty array if all you see is generic greetings).");
  sections.push("- 3-6 taboos.");
  sections.push("");
  sections.push("OUTPUT ONLY the JSON. No prose, no markdown fences.");

  return sections.join("\n");
}
