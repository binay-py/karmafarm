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
  if (!key) return null;

  // Acquire single-flight lock.
  const { subProfiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
  const prior = subProfiles[key] || emptyProfile(key);
  subProfiles[key] = { ...prior, studyingAt: Date.now() };
  await chrome.storage.local.set({ [SUB_PROFILES_KEY]: subProfiles });

  try {
    // Step 1+2: fetch posts and their threads in parallel where possible.
    const listings = await fetchSubredditPosts(key, { sort: "hot", limit: POSTS_TO_STUDY });
    if (!listings || listings.length === 0) {
      await releaseLock(key, prior);
      return prior;
    }

    // Also fetch rules — they inform taboos.
    let rules = [];
    try { rules = await fetchSubredditRules(key); } catch (_) {}

    // For each post: fetch full thread → diversity-sample comments.
    const studied = [];
    for (const listing of listings) {
      try {
        const { post, comments } = await fetchPost(key, listing.postId);
        const sampled = sampleCommentsByScore(comments);
        studied.push({ post, samples: sampled });
      } catch (e) {
        // Skip failures (404, rate limit) — keep going with what we have.
        console.warn("[sub-study] post fetch failed:", listing.postId, e?.message);
      }
    }

    if (studied.length === 0) {
      await releaseLock(key, prior);
      return prior;
    }

    // Step 3: build the study prompt with HIGH/MIDDLE/LOW labels.
    const prompt = buildStudyPrompt(key, studied, rules, prior);

    // Step 4: LLM call.
    let raw;
    try {
      raw = await llmCall(prompt, { task: "distill" });
    } catch (e) {
      console.warn("[sub-study] llmCall failed:", e?.message);
      await releaseLock(key, prior);
      return prior;
    }

    // Step 5: parse + merge + save.
    const parsed = parseDistillationJson(raw);
    if (!parsed) {
      console.warn("[sub-study] could not parse LLM response");
      await releaseLock(key, prior);
      return prior;
    }

    const merged = mergeProfiles(prior, parsed, key);
    merged.lastStudiedAt = Date.now();
    merged.studyingAt = 0;
    merged.studiedPostCount = (prior.studiedPostCount || 0) + studied.length;

    const after = await chrome.storage.local.get(SUB_PROFILES_KEY);
    const profiles = after[SUB_PROFILES_KEY] || {};
    profiles[key] = merged;
    await chrome.storage.local.set({ [SUB_PROFILES_KEY]: profiles });
    return merged;
  } catch (e) {
    console.warn("[sub-study] crashed:", e);
    await releaseLock(key, prior);
    return null;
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

function buildStudyPrompt(sub, studied, rules, priorProfile) {
  const sections = [];

  sections.push(`STUDY THIS SUBREDDIT: r/${sub}`);
  sections.push("");
  sections.push(
    "You're learning how this community writes. Below are real posts from " +
    "the sub, each with a diversity sample of comments bucketed by score:"
  );
  sections.push("  HIGH-SCORE = community rewarded these — patterns that LAND");
  sections.push("  MIDDLE     = baseline register — the sub's normal sound");
  sections.push("  LOW-SCORE  = community ignored or downvoted — patterns to AVOID");
  sections.push("");
  sections.push("Use HIGH-SCORE for whatWorks; MIDDLE for tone/voice/length defaults;");
  sections.push("LOW-SCORE for communityTaboos / whatFails. ALL learning comes from these");
  sections.push("real samples — do NOT invent patterns the data doesn't show.");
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
    samples.forEach((c) => {
      const bucket = (c.bucket || "MIDDLE").padEnd(6, " ");
      const body = stripMarkdown(c.body || "").slice(0, COMMENT_BODY_CAP);
      sections.push(`  [${bucket} ${c.score}↑] u/${c.author}: ${body}`);
    });
    sections.push("");
  });

  // Output schema — same as the old distillation so mergeProfiles works.
  sections.push("OUTPUT a JSON object with these keys:");
  sections.push("  writingStyle, whatWorksForPosts, whatFailsForPosts,");
  sections.push("  whatWorksForComments, whatFailsForComments,");
  sections.push("  openerPatterns, communityTaboos");
  sections.push("");
  sections.push("Shape:");
  sections.push("  writingStyle: { tone: string[], voice: string, lengthRange: { post: [min,max], comment: [min,max] }, formality: \"low\"|\"medium\"|\"high\" }");
  sections.push("    - tone[]: ONLY tone descriptor words (1-2 words each). Examples: \"conversational\", \"dry\", \"warm\", \"sarcastic\", \"informative\", \"blunt\". NEVER content categories.");
  sections.push("    - lengthRange.comment: MUST be within [1,6] sentences. Reddit comments are short.");
  sections.push("    - lengthRange.post: realistic word counts, ~50-600.");
  sections.push("  whatWorks*: [{ pattern: string, confidence: 0..1 }] — derived from HIGH-SCORE samples");
  sections.push("  whatFails*: [{ pattern: string, confidence: 0..1 }] — derived from LOW-SCORE samples + rules");
  sections.push("  openerPatterns: string[] — common first words/phrases in MIDDLE+HIGH samples");
  sections.push("  communityTaboos: string[] — explicit don'ts from rules + LOW-SCORE patterns");
  sections.push("");
  sections.push("RULES:");
  sections.push("- Be specific. \"share your own MRR number\" > \"be authentic\".");
  sections.push("- Patterns must be grounded in the samples above. No invention.");
  sections.push("- 3-6 items per whatWorks/whatFails. 5-8 openers. 3-6 taboos.");
  sections.push("- OUTPUT ONLY the JSON. No prose, no markdown fences.");

  return sections.join("\n");
}
