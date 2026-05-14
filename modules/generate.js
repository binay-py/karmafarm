// ===== Generate module =====
// LLM-driven content production: prompt assembly, generation handlers,
// result parsing, and the persona suggester. Depends on:
//   ai.js       — llmCall, pickProviderForTask, getDualAiStrategy
//   memory.js   — sub profiles (sub-driven; populated by sub-study.js)
//   reddit.js   — hot posts, viral block, top comments, rules, promo regex
//   premium.js  — quota + premium-feature gating

import {
  llmCall,
  pickProviderForTask,
  getDualAiStrategy,
} from "./ai.js";

import {
  SUB_PROFILES_KEY,
  formatSubMemoryBlock,
  getSubProfile,
} from "./memory.js";

import {
  fetchSubredditPosts,
  fetchPost,
  sampleCommentsByScore,
} from "./reddit-api.js";

import { compressThread } from "./thread-compress.js";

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
  looksLikePromotion,
  fetchHotPosts,
  formatHotPostsBlock,
  handleGetSubredditRules,
} from "./reddit.js";

import {
  FREE_DAILY_LIMIT,
  getPremiumStatus,
  incrementGenerationCount,
} from "./premium.js";

// ============================================================
// Tone instruction map (user-selectable tone overrides)
// ============================================================

export const TONE_INSTRUCTIONS = {
  default: "",
  funny:
    ">>> MANDATORY TONE — THE USER SELECTED 'FUNNY'. THIS OVERRIDES ALL OTHER TONE GUIDANCE <<<\nYou MUST be funny, witty, and humorous. Use jokes, puns, wordplay, and comedic timing. Think r/funny energy — make people actually laugh or exhale through their nose. Even if the comment you're replying to is serious, find the humor in it. Do NOT match their energy — be FUNNY instead. This is non-negotiable.",
  wholesome:
    ">>> MANDATORY TONE — THE USER SELECTED 'WHOLESOME'. THIS OVERRIDES ALL OTHER TONE GUIDANCE <<<\nYou MUST be warm, supportive, and wholesome. Positive energy, encouraging words. Think r/MadeMeSmile vibes — make people feel good. Even if the comment is rude, respond with kindness. Do NOT match their energy — be WHOLESOME instead. This is non-negotiable.",
  controversial:
    ">>> MANDATORY TONE — THE USER SELECTED 'CONTROVERSIAL'. THIS OVERRIDES ALL OTHER TONE GUIDANCE <<<\nYou MUST be provocative and controversial. Take a strong stance. Be bold and opinionated — the kind of take that gets 500 comments arguing. Dont be hateful, just spicy. Do NOT play it safe — be CONTROVERSIAL. This is non-negotiable.",
  informative:
    ">>> MANDATORY TONE — THE USER SELECTED 'INFORMATIVE'. THIS OVERRIDES ALL OTHER TONE GUIDANCE <<<\nYou MUST be informative and educational but still sound like a real person. Share facts, knowledge, explanations casually like you're explaining to a friend, not writing a textbook. Do NOT just react emotionally — be INFORMATIVE. This is non-negotiable.",
  sarcastic:
    ">>> MANDATORY TONE — THE USER SELECTED 'SARCASTIC'. THIS OVERRIDES ALL OTHER TONE GUIDANCE <<<\nYou MUST be sarcastic and dry. Heavy sarcasm, deadpan delivery. Think the driest, most sarcastic person you know typing on reddit at 2am. Do NOT be genuine or sincere — be SARCASTIC. This is non-negotiable.",
};

// ============================================================
// Anti-AI rules — universal LLM-tell catches
// ============================================================
//
// ANTI_AI_RULES is the universal infrastructure floor — always injected
// regardless of persona, profile, or mode. It encodes the format-level
// LLM tells (em dashes, "Not X but Y", corporate vocab, etc.) that get
// flagged instantly by readers. The persona's own `voice` field handles
// register / slang / casing — orthogonal concerns, never duplicated here.

export const ANTI_AI_RULES = [
  "ANTI-AI RULES:",
  "",
  "NEVER:",
  "- em dashes (— or --), or hyphens between clauses (compound words like \"well-known\" are fine)",
  "- \"Not X, but Y\" or \"Not X. Not Y. Z.\" structures",
  "- corporate verbs: leverage, utilize, navigate, dive into, unpack, delve, streamline, facilitate",
  "- buzzwords: comprehensive, robust, game-changer, paradigm, synergy, ecosystem, landscape",
  "- essay connectives: Moreover, Furthermore, Additionally, In conclusion, In summary",
  "- hedging: \"It's worth noting\", \"I'd argue\", \"In my humble opinion\", \"It goes without saying\", \"At the end of the day\", \"Needless to say\"",
  "- clichés: \"Let that sink in\", \"Read that again\", \"Fair point\", \"Great question!\", \"Absolutely!\", \"I'd be happy to\", \"I'll say it louder\", \"Let me get this straight\"",
  "- announced emotion (\"this made me close my laptop\"). Show via specific detail instead",
  "- source laundering (\"someone said\", \"one person pointed out\", \"the comments are heated\")",
  "- round numbers ($50, 1000). Use awkward-specific ones ($47.23, 1247)",
  "",
  "ALWAYS:",
  "- apostrophes in contractions: don't, can't, it's, I'm. Never dont/cant/its",
  "- vary sentence length — mix tight and loose",
  "- be opinionated, react emotionally, don't hedge",
].join("\n");

// ============================================================
// Promote-style guides — selected via promoStyle dropdown
// ============================================================

// Promote style guides — compressed to one declarative line each.
// Older 5-bullet expansions cost ~80 tokens each and largely restated the
// same idea. The single line captures the essential constraint.
export const PROMO_STYLE_GUIDES = {
  subtle:   "STYLE: Subtle. Lead with a relevant observation about what OP/the thread is discussing. Mention your project ONCE casually as something you built. No URL. The post must still be useful with the project mention stripped out.",
  story:    "STYLE: Story. First-person narrative — problem hit → what you tried → what you built. Project is the OUTCOME, not a name-drop mid-text. Avoid feature lists; let curiosity do the work. One sentence at the end can name it. URL only if rules clearly allow.",
  direct:   "STYLE: Direct. You ARE the maker. Hook tied to OP's situation → bridge to what your project does → one concrete capability → URL on its own line → soft CTA. URL is REQUIRED.",
  question: "STYLE: Question. Ask a genuine community question that connects to what your project does. Use the project as context (\"I'm building X that does Y — curious how you'd handle Z?\"). Don't pitch; ask.",
};

// How many "always do" project items survive per style. Story/Question
// styles are narrative — overloading them with feature mentions kills the
// approach. Direct/Subtle can carry more.
const PROMO_DOLIST_CAP = {
  story:    2,
  question: 2,
  subtle:   3,
  direct:   5,
};

// ============================================================
// Promote prompt — wraps the base prompt with project + rules + style
// ============================================================
//
// Order matters: the LLM weights what it reads LAST. Page context comes
// first (so it has the situation), then the promote intent block last
// (so it dominates the final output decision).

export function buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules, viralBlock = "", ctx = {}) {
  const sub = (subreddit || "").replace(/^r\//, "");
  const base = buildPrompt(subreddit, topic, mode, tone, persona, "", viralBlock, ctx);
  const styleKey = PROMO_STYLE_GUIDES[promoStyle] ? promoStyle : "subtle";
  const styleLine = PROMO_STYLE_GUIDES[styleKey];

  // Compact project block. doList filtered by style — Story/Question can't
  // carry 5 feature mentions without killing the approach; Direct can.
  const doCap = PROMO_DOLIST_CAP[styleKey] || 3;
  const doList = Array.isArray(project.doList) ? project.doList.slice(0, doCap) : [];
  const dontList = Array.isArray(project.dontList) ? project.dontList.slice(0, 4) : [];
  const projectBlock = [
    "=== YOUR PROJECT (you BUILT this, you are the MAKER) ===",
    `Name: ${project.name || "(unnamed)"}` + (project.url ? ` · URL: ${project.url}` : ""),
    `Pitch: ${project.pitch}`,
    project.audience ? `Audience: ${project.audience}` : "",
    doList.length ? "Do: " + doList.join(" · ") : "",
    dontList.length ? "Don't: " + dontList.join(" · ") : "",
    "You are NOT a user of this project — never write \"I've been using X\" or \"a tool I tried\". You built it.",
    "=== END PROJECT ===",
  ].filter(Boolean).join("\n");

  // Subreddit rules — kept compact: shortName + a 200-char description.
  // When rules are present they override the promotional intent.
  const rulesBlock = rules && rules.length
    ? [
        `=== r/${sub} RULES (these override promotion) ===`,
        ...rules.slice(0, 8).map((r, i) => {
          const flag = r.forbidsPromotion ? " ⚠" : "";
          const body = (r.description || "").slice(0, 200);
          return `${i + 1}. ${r.shortName || "Rule " + (i + 1)}${flag}${body ? " — " + body : ""}`;
        }),
        "If a rule conflicts with promotion, the rule wins.",
        "=== END RULES ===",
      ].join("\n")
    : "";

  // Compact promote intent — one bridge line + style line + one-bullet check.
  // The model weights the LAST block most, so this lands as the dominant
  // guidance over the base prompt's tone/reply rules.
  const intentBlock = [
    "=== PROMOTE INTENT (read LAST, overrides base tone on conflict) ===",
    "Find the honest connection between OP's situation and your project. If there isn't one, drop the promotion and write a regular helpful reply.",
    styleLine,
    "Check: writing as MAKER (not user), project connects to THIS thread, still reads like a real comment.",
    "=== END INTENT ===",
  ].join("\n");

  return [
    rulesBlock,
    base,
    projectBlock,
    intentBlock,
  ].filter(Boolean).join("\n\n");
}

// ============================================================
// Base prompt builder — modes: titles, post, fullpost, comment (reply/OP)
// ============================================================

export function buildPrompt(subreddit, topic, mode, tone, persona, reaction, viralBlock = "", ctx = {}) {
  const sub = subreddit.replace(/^r\//, "");

  // Viral context is injected as its own block, separate from the POST block.
  // This is "here's what's hot on the sub for tone reference" — distinct from
  // "here's the specific post you're responding to". Wrapped in a clear
  // pre-block label so the LLM never confuses the two.
  const viralSection = viralBlock ? viralBlock + "\n\nThe titles above are community reference, NOT the post you're responding to. Use them only to match the sub's tone, length, and hook style.\n" : "";

  // Detect refinement instruction (kept in topic — it's the user's own
  // "regenerate with this change" steer).
  const refineMatch = topic.match(/\[REFINEMENT\]:\s*([\s\S]+?)$/);
  const refinement = refineMatch ? refineMatch[1].trim() : "";
  const cleanedTopic = refineMatch
    ? topic.replace(/\n*\[REFINEMENT\]:\s*[\s\S]+?$/, "").trim()
    : topic;

  // Structured-params path (preferred) vs legacy regex-marker fallback.
  // The popup now sends `ctx` with { isUserOP, replyTarget, allComments,
  // parentChain }. Older callers (or content-script flows) still embed
  // [YOU ARE THE OP …] / [ALL COMMENTS …] / [REPLY TO THIS COMMENT …]
  // markers inside the topic; the regex branch is a fallback only used
  // when the structured field is absent.
  const isUserOP = ctx.isUserOP === true
    || /\[YOU ARE THE OP OF THIS POST\]/.test(cleanedTopic);
  let workingTopic = cleanedTopic
    .replace(/\n*\[YOU ARE THE OP OF THIS POST\]\n*/g, "\n")
    .trim();

  let allCommentsContext = "";
  if (typeof ctx.allCommentsBlock === "string" && ctx.allCommentsBlock.trim()) {
    allCommentsContext = ctx.allCommentsBlock.trim();
  } else {
    const allCommentsMatch = workingTopic.match(
      /\[ALL COMMENTS ON THIS POST[^\]]*\]:([\s\S]*?)--- end of all comments ---/
    );
    if (allCommentsMatch) {
      allCommentsContext = allCommentsMatch[1].trim();
      workingTopic = workingTopic
        .replace(/\n*\[ALL COMMENTS ON THIS POST[^\]]*\]:[\s\S]*?--- end of all comments ---\n*/g, "\n")
        .trim();
    }
  }

  let threadContext = "";
  if (typeof ctx.parentChainBlock === "string" && ctx.parentChainBlock.trim()) {
    threadContext = ctx.parentChainBlock.trim();
  } else {
    const threadMatch = workingTopic.match(
      /\[(?:DIRECT )?THREAD CONTEXT[^\]]*\]:([\s\S]*?)--- end of thread context ---/
    );
    if (threadMatch) {
      threadContext = threadMatch[1].trim();
      workingTopic = workingTopic
        .replace(/\n*\[(?:DIRECT )?THREAD CONTEXT[^\]]*\]:[\s\S]*?--- end of thread context ---\n*/g, "\n")
        .trim();
    }
  }

  let commentSentiment = "";
  let commentTypes = [];
  if (ctx.replyTarget && (ctx.replyTarget.sentiment || ctx.replyTarget.types)) {
    commentSentiment = String(ctx.replyTarget.sentiment || "");
    commentTypes = Array.isArray(ctx.replyTarget.types) ? ctx.replyTarget.types : [];
  } else {
    const analysisMatch = workingTopic.match(
      /\[COMMENT ANALYSIS:\s*sentiment=(\w+),\s*type=([^\]]+)\]/
    );
    if (analysisMatch) {
      commentSentiment = analysisMatch[1];
      commentTypes = analysisMatch[2].split("+");
    }
  }
  workingTopic = workingTopic
    .replace(/\n*\[COMMENT ANALYSIS:[^\]]*\]\n*/g, "\n")
    .trim();

  // Reply target — structured-param wins. Falls back to the legacy
  // [REPLY TO THIS COMMENT …] marker. `mode === "reply"` is the
  // explicit signal; everything else with no replyTarget falls into the
  // comment-on-post branch.
  let isReply = false, replyAuthor = "", replyRole = "", replyTarget = "";
  if (mode === "reply" && ctx.replyTarget && ctx.replyTarget.body) {
    isReply = true;
    replyAuthor = "u/" + (ctx.replyTarget.author || "someone");
    replyRole = ctx.replyTarget.isOP ? "OP" : "commenter";
    replyTarget = String(ctx.replyTarget.body).trim();
  } else {
    const replyMatch = workingTopic.match(
      /\[REPLY TO THIS COMMENT(?: by (u\/\S+)(?: \((\w+)\))?)?\]:\s*([\s\S]+?)$/
    );
    if (replyMatch) {
      isReply = true;
      replyAuthor = replyMatch[1] || "someone";
      replyRole = replyMatch[2] || "commenter";
      replyTarget = replyMatch[3].trim();
      workingTopic = workingTopic.replace(replyMatch[0], "").trim();
    }
  }

  const topicNoAnalysis = workingTopic;

  // Build extra blocks for tone, persona, reaction, refinement
  const toneBlock =
    tone && TONE_INSTRUCTIONS[tone] ? "\n\n" + TONE_INSTRUCTIONS[tone] : "";

  let personaBlock = "";
  if (persona) {
    personaBlock = [
      "",
      "",
      "CHARACTER/PERSONA — You are playing this character:",
      `Name: ${persona.name}`,
      persona.age ? `Age: ${persona.age}` : "",
      persona.description ? `Description: ${persona.description}` : "",
      persona.interests ? `Interests: ${persona.interests}` : "",
      persona.quirks ? `Quirks/Style: ${persona.quirks}` : "",
      "Stay in character for everything you write. Use this persona's voice and perspective.",
    ]
      .filter((l) => l !== "")
      .join("\n");
  }

  const hasUserTone = tone && tone !== "default" && TONE_INSTRUCTIONS[tone];

  let reactionBlock = "";
  if (reaction) {
    reactionBlock = `\n\n>>> REACTION STYLE (user selected this) — ${reaction}. Follow this reaction approach. <<<`;
  }

  let refineBlock = "";
  if (refinement) {
    refineBlock = `\n\nADDITIONAL INSTRUCTION FROM USER: ${refinement}`;
  }

  // Build pre-analysis block for AI (only for replies)
  let analysisBlock = "";
  if (isReply && (commentSentiment || commentTypes.length > 0)) {
    const typeMap = {
      question: "they're ASKING A QUESTION — answer it directly",
      advice: "they're GIVING ADVICE — respond to their suggestion specifically",
      story: "they're SHARING A PERSONAL STORY — relate to it or react to their experience",
      technical: "this is a TECHNICAL/CODE comment — engage with the technical content",
      joke: "they're being FUNNY/JOKING — match that humor energy, banter back",
      rant: "they're RANTING/VENTING — empathize or push back depending on if they're right",
      agreement: "they AGREE with the post/thread — validate them, build on their point, dont question allies",
      disagreement: "they DISAGREE — decide if they're right or wrong and respond accordingly",
      correction: "they're CORRECTING/FACT-CHECKING — acknowledge if they're right, defend if they're wrong",
      reaction: "this is a SHORT REACTION — keep your reply similarly brief and punchy",
      detailed: "this is a LONG DETAILED comment — give it a real, substantive response",
      general: "general comment — read the content carefully and respond to what they actually said",
    };
    const typeTips = commentTypes.map(t => typeMap[t] || "").filter(Boolean);
    analysisBlock = [
      "",
      "",
      ">>> PRE-ANALYSIS (the comment you're replying to has been analyzed) <<<",
      `DETECTED SENTIMENT: ${commentSentiment}`,
      `COMMENT TYPE: ${commentTypes.join(", ")}`,
      typeTips.length > 0 ? "WHAT THIS MEANS FOR YOUR REPLY:" : "",
      ...typeTips.map(t => "- " + t),
      "USE THIS ANALYSIS — dont ignore it. It tells you exactly what kind of comment this is.",
      ">>> END PRE-ANALYSIS <<<",
    ].filter(Boolean).join("\n");
  }

  const extras = toneBlock + personaBlock + reactionBlock + refineBlock + analysisBlock;

  // Voice authority hierarchy:
  //   ANTI_AI_RULES — universal format-tell catches (em dashes, corporate verbs)
  //   persona.voice — register / slang / casing, written by the suggester
  //                   at persona-creation time based on the persona's age
  //                   + the actual sub culture mined from real comments.
  // The persona is required (handleGenerate gates on persona + persona.voice).
  const voiceBlock = ANTI_AI_RULES + "\n\n" + (persona?.voice || "");

  if (mode === "fullpost") {
    const flairsMatch = topicNoAnalysis.match(/\[AVAILABLE FLAIRS\]:\s*(.+)/);
    const flairsList = flairsMatch ? flairsMatch[1].trim() : "";
    const topicClean = topicNoAnalysis.replace(/\n*\[AVAILABLE FLAIRS\]:\s*.+/g, "").trim();

    const flairInstruction = flairsList
      ? `>>> IMPORTANT: The ONLY available flairs are: ${flairsList}\nYou MUST pick one from this exact list. Do NOT make up your own flair. If none fit, write "None".`
      : `Suggest a short flair (1-3 words) that fits the post. If the subreddit doesn't typically use flairs, write "None".`;

    return [
      `You're a real person creating a full Reddit post on r/${sub}. Generate a title, flair, and post body together.`,
      extras,
      viralSection,
      `Topic/context: ${topicClean}`,
      "",
      voiceBlock,
      "",
      "OUTPUT FORMAT — You MUST follow this EXACT format:",
      "TITLE: <your post title here>",
      "FLAIR: <flair text here>",
      "BODY: <your post body here>",
      "",
      "TITLE RULES:",
      "- Casual, messy, like a real person typed it on their phone",
      "- Under 300 chars. No hashtags, no emojis unless r/" + sub + " uses them",
      "",
      "FLAIR RULES:",
      "- " + flairInstruction,
      "",
      "POST BODY RULES:",
      "- Start with something that grabs attention",
      "- Short paragraphs, 100-400 words",
      "- Sound like a real experience or opinion, not a content piece",
      "- End whenever it feels natural",
      "",
      "Output ONLY the TITLE/FLAIR/BODY format above. Nothing else.",
    ].join("\n");
  }

  if (mode === "titles") {
    return [
      `Pretend you're a real person who browses r/${sub} daily. You're coming up with post titles.`,
      extras,
      viralSection,
      `Topic/context: ${topicNoAnalysis}`,
      "",
      voiceBlock,
      "",
      "TITLE RULES:",
      "- Type titles like a real person would — messy, casual, not perfect",
      "- Mix it up: a rant, a question, a hot take, a story, something funny",
      "- Lowercase is fine. incomplete sentences are fine. 'bro why does...' is fine",
      "- Under 300 chars each",
      "- No hashtags. no emojis unless r/" +
        sub +
        " literally uses them all the time",
      "",
      "Give me exactly 5 titles, numbered 1-5. nothing else.",
    ].join("\n");
  }

  if (mode === "post") {
    return [
      `You're a real person posting on r/${sub}. Write like you're ranting to your friends or sharing something that happened to you.`,
      extras,
      viralSection,
      `Topic/context: ${topicNoAnalysis}`,
      "",
      voiceBlock,
      "",
      "POST RULES:",
      "- Start with something that grabs attention — dont be boring",
      "- Short paragraphs, the way people actually type on reddit",
      "- 100-400 words. dont pad it. if you're done you're done",
      "- Sound like a real experience or real opinion, not a content piece",
      "- End whenever it feels natural. dont force a conclusion",
      "- NO title, just the post body",
      "",
      "Output only the post text. ready to paste into reddit.",
    ].join("\n");
  }

  // ===== Comment-side modes — three explicit branches =====
  //
  // (1) REPLY:  user picked a specific comment to reply to.
  //             TARGET = that comment. Post body + parent chain = CONTEXT.
  // (2) COMMENT (OP):  user is the OP, dropping a top-level comment on
  //             their OWN post. TARGET = the post they wrote.
  // (3) COMMENT (default): user is dropping a top-level comment on
  //             SOMEONE ELSE's post. TARGET = the post. Other comments
  //             are CONTEXT — the LLM must NOT reply to any of them.
  //
  // No regex inference inside branches — the routing decision was made
  // above using ctx (structured params) with a regex fallback for legacy
  // string markers.

  if (isReply) {
    const postContext = topicNoAnalysis;
    const allCommentsBlock = allCommentsContext
      ? `\nOTHER COMMENTS IN THE THREAD (background only — do NOT reply to any of these):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    const threadBlock = threadContext
      ? `\nPARENT CHAIN (the conversation leading INTO the comment you're replying to):\n"""\n${threadContext}\n"""\n`
      : "";
    const opSelfNote = isUserOP
      ? "\nYOU WROTE THE POST (you are OP). Respond with authority on your own topic."
      : "";
    const energyRule = hasUserTone
      ? "Use the user's selected tone — overrides energy matching."
      : "Match their energy: nice = nice back, rude = clap back, sarcasm = banter, trolling = one-liner roast. Never be nice to rude or rude to nice.";
    return [
      `>>> TARGET: reply to a SPECIFIC comment by ${replyAuthor} on r/${sub} <<<`,
      `You are NOT replying to the post. You are NOT replying to other commenters. The ONE comment shown at the bottom of this prompt is what you respond to.`,
      extras,
      viralSection,
      `POST (background context — the thread this comment lives in):`,
      `"""`,
      postContext,
      `"""`,
      threadBlock,
      allCommentsBlock,
      opSelfNote,
      ``,
      `>>> THE COMMENT YOU ARE REPLYING TO — by ${replyAuthor}${replyRole === "OP" ? " (they are the OP)" : ""} <<<`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "Before writing: read the parent chain; identify their stance (agree/disagree/neutral) and intent (helping/asking/correcting/joking/trolling); decide if they're right or wrong. Never question someone clearly agreeing.",
      energyRule,
      "",
      voiceBlock,
      "",
      "REPLY RULES:",
      "- Engage with what THIS commenter said, not the post and not the other commenters.",
      "- If they posted code: engage with the actual code, not \"nice code\".",
      "- If they're wrong: correct them. If rude about being wrong: roast them for it.",
      "- Respond to their specific content, not the general thread vibe.",
      "- 1-4 sentences. Longer only when technical content needs it.",
      "- Don't start with \"Great point!\" / \"This!\" / \"Absolutely!\" / \"Thanks for your comment\".",
      "",
      "Give me exactly 3 reply options — each a DIFFERENT approach:",
      "1. Agree/build (if right) or disagree (if wrong).",
      "2. Share a personal experience or add new info.",
      "3. Shorter/punchier — funny, sarcastic, or a one-liner.",
      "Number them 1-3. Nothing else.",
    ].join("\n");
  }

  if (isUserOP) {
    const opPostContext = topicNoAnalysis;
    const opAllCommentsBlock = allCommentsContext
      ? `\nOTHER COMMENTS ON YOUR POST (background — what people are saying. Do NOT reply to any of them; pick one with Reply mode for that):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    return [
      `>>> TARGET: comment on YOUR OWN post on r/${sub} (you are OP) <<<`,
      `You wrote this post. You're dropping a top-level comment on it — adding context, an update, or a follow-up thought. You are NOT replying to any specific commenter below.`,
      extras,
      viralSection,
      `YOUR POST:`,
      `"""`,
      opPostContext,
      `"""`,
      opAllCommentsBlock,
      "",
      "ANALYZE YOUR OWN POST FIRST:",
      "- What kind of post is this? (question, rant, showing off, asking for help, sharing code, sharing a story?)",
      "- Does the post contain code, links, images, or technical content?",
      "- What useful thing can you add as the OP that you didn't say in the original post?",
      "",
      voiceBlock,
      "",
      "OP COMMENT RULES:",
      "- Add something NEW — extra context, a follow-up, a clarification, an update, a reaction to the thread.",
      "- Don't repeat what's already in the post.",
      "- Don't address any specific commenter — this is a top-level comment, not a reply.",
      "- Keep it natural. 1-4 sentences each.",
      "",
      "Give me exactly 3 comment options, numbered 1-3. Nothing else.",
    ].join("\n");
  }

  // ===== Default: top-level comment on someone else's post =====
  // This is the case that historically went wrong — the LLM would pick
  // one of the comments in the thread and reply to THAT instead of the
  // post. The header here is loud about the target.
  const generalCommentsBlock = allCommentsContext
    ? `\nOTHER COMMENTS ON THIS POST (background context — what others are saying so you don't repeat them. Do NOT reply TO any of them. To reply to a specific commenter, the user would explicitly pick one):\n"""\n${allCommentsContext}\n"""\n`
    : "";
  const energyMatchGeneral = hasUserTone
    ? "- YOUR TONE: Follow the user's selected tone (see above). This overrides energy matching."
    : "- MATCH THE POST's energy: wholesome → warm. rant → empathize or push back. funny → be funny back. bad take → call it out. READ THE POST.";
  return [
    `>>> TARGET: the POST itself on r/${sub} <<<`,
    `You are dropping a top-level comment ON THE POST below. You are NOT replying to any commenter — the comments are background only. If the post asks a question, answer the POST's question. If the post pitches/shows something, react to the POST's content. Treat the comments as "what others already said so I won't repeat them" — never as a target.`,
    extras,
    ``,
    viralSection,
    `>>> THE POST YOU'RE COMMENTING ON <<<`,
    `"""`,
    topicNoAnalysis,
    `"""`,
    generalCommentsBlock,
    "",
    "ANALYZE THE POST FIRST:",
    "- What kind of post is this? (question, rant, tutorial, meme, code, showcase, discussion, help request, rage bait, hot take, flex?)",
    "- Does the POST contain a direct question? If yes — answer IT.",
    "- Does the POST pitch / show a product / share an update? React to THAT.",
    energyMatchGeneral,
    "- What would a real person with relevant experience actually comment ON THIS POST?",
    "",
    voiceBlock,
    "",
    "COMMENT RULES:",
    "- React to the POST's content, not the comments shown for context.",
    "- If the POST has CODE: engage with that code.",
    "- If the POST has a QUESTION: actually answer it.",
    "- Mix em up: one technical/specific, one casual reaction, one adding your own experience.",
    "- 1-4 sentences each. Longer if the post has technical content worth engaging with.",
    "- Don't start every comment with 'I'. Mix up how you open.",
    "- No emojis unless r/" + sub + " actually uses them.",
    "",
    "Give me exactly 3 comments, numbered 1-3. Nothing else.",
  ].join("\n");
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
  subreddit, topic, mode, tone, personaId, reaction,
  flavor, promoStyle, projectId, threadId, threadPost,
  // Structured comment-side params (preferred over topic-string markers).
  // - replyTarget: { author, body, isOP, sentiment?, types? } when mode==="reply"
  // - allCommentsBlock: pre-formatted "OTHER COMMENTS …" text from popup
  // - parentChainBlock: pre-formatted parent-chain text from popup
  // - isUserOP: true when user is OP of this post (modifier on both comment + reply modes)
  replyTarget, allCommentsBlock, parentChainBlock, isUserOP,
}) {
  try {
    const activeCfg = await pickProviderForTask("generate");
    if (!activeCfg) {
      return { error: "No AI provider configured. Open Settings and add an API key." };
    }

    // Check daily generation limit for free users
    const premium = await getPremiumStatus();
    if (premium.limitReached) {
      return {
        error: `Daily limit reached (${FREE_DAILY_LIMIT}/${FREE_DAILY_LIMIT}). Upgrade to Premium for unlimited generations.`,
        limitReached: true,
      };
    }

    // PRO-gate Promote-my-thing flavor
    if (flavor === "promote" && !premium.isPremium) {
      return {
        error: "Promote-my-thing is a Premium feature. Upgrade to use it.",
        proRequired: true,
      };
    }

    // Persona is REQUIRED. Voice authority comes from the picked persona —
    // its `voice` field is the SINGLE source of register/slang/casing
    // rules, written by the suggester at creation time. No persona, no
    // voice, no fallback — surface the gap.
    if (!personaId) {
      return { error: "Pick a persona before generating.", noPersona: true };
    }
    const { personas = [] } = await chrome.storage.local.get("personas");
    const persona = personas.find((p) => p.id === personaId) || null;
    if (!persona) {
      return { error: "Selected persona not found. Pick another and try again.", noPersona: true };
    }
    if (!persona.voice || !String(persona.voice).trim()) {
      // Old-schema persona saved before the voice field existed. Force a
      // regenerate-suggest pass instead of silently picking a default
      // register — that's exactly the silent fallback this rule forbids.
      return {
        error: `Persona "${persona.name}" has no voice block. Re-run "Suggest personas" to refresh it.`,
        noPersonaVoice: true,
      };
    }
    // Mood (reaction directive) is required for modes that surface the
    // persona stance picker — comment + fullpost. Without it the persona
    // has no specific instruction for THIS reply; we'd silently generate
    // a generic "in-character" output, which is exactly the fallback
    // pattern we forbid.
    const moodRequired = mode === "comment" || mode === "reply" || mode === "fullpost";
    if (moodRequired && !reaction) {
      return { error: "Pick a mood — it's the persona's stance for this reply.", noMood: true };
    }

    // Load project + rules for promote flavor
    let project = null;
    let rules = null;
    if (flavor === "promote") {
      const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
      project = projectId ? projects[projectId] : (activeProjectId ? projects[activeProjectId] : null);
      if (!project || !project.pitch) {
        return { error: "No project configured. Set up Your Project in Settings first." };
      }
      const rulesRes = await handleGetSubredditRules({ subreddit });
      if (rulesRes.success) rules = rulesRes.rules;
    }

    // Comment mode: pull the post + thread fresh from Reddit, compress it
    // (>8000 chars triggers layered compression), and label the block so
    // the LLM treats it as canonical. content.js's scrape gets stale fast
    // for active threads — fresh fetch keeps replies relevant. Fail soft:
    // if Reddit is down, the topic blob from content.js still gets the
    // generation through.
    // Live-thread fetch — only when there's a Reddit thread we're operating
    // inside (comment OR reply mode). Shape adapts per mode so the LLM
    // doesn't see comments dumped twice (once here, once in OTHER COMMENTS).
    //
    //  - mode === "comment": include POST BODY ONLY. The comments list
    //    stays in OTHER COMMENTS (context-labeled). Avoids the LLM
    //    latching onto a juicy comment as the reply target.
    //  - mode === "reply":   include POST BODY + parent chain. The
    //    target comment is in the prompt builder under THE COMMENT YOU
    //    ARE REPLYING TO. Other thread comments stay in OTHER COMMENTS.
    let liveThreadBlock = "";
    const isCommentSide = mode === "comment" || mode === "reply";
    if (isCommentSide && threadPost?.url) {
      try {
        const postId = extractPostIdFromUrl(threadPost.url);
        const subKey = (subreddit || "").replace(/^r\//, "").toLowerCase();
        if (postId && subKey) {
          const { post, comments } = await fetchPost(subKey, postId);
          // Compress only when mode needs comments. For mode==="comment"
          // we send empty comments — post body alone is what we want.
          const compressed = await compressThread({
            postBody: post?.selftext || "",
            parentChain: [],
            comments: mode === "reply" ? (comments || []) : [],
          });
          liveThreadBlock = formatLiveThreadBlock(compressed, post?.title || threadPost.title || "");
        }
      } catch (e) {
        console.warn("[generate] live thread fetch failed:", e?.message || e);
      }
    }

    // Hot posts as a viral-context block. Always include for post-side
    // modes; for comment/reply, only include when the live thread is
    // short enough that adding ~10 titles won't crowd out the actual
    // conversation context.
    let viralBlock = "";
    const includeViral = !isCommentSide || liveThreadBlock.length < 1000;
    if (includeViral) {
      try {
        const hotPosts = await fetchHotPosts(subreddit);
        viralBlock = formatHotPostsBlock(
          (subreddit || "").replace(/^r\//, ""),
          hotPosts
        );
      } catch (_) { /* no-op */ }
    }

    // Bundle the structured comment-side context for buildPrompt. Empty
    // strings mean "fall back to legacy topic-marker parsing" — keeps
    // older popup builds working until they're updated.
    const promptCtx = {
      isUserOP: isUserOP === true,
      replyTarget: replyTarget || null,
      allCommentsBlock: allCommentsBlock || "",
      parentChainBlock: parentChainBlock || "",
    };

    let prompt = flavor === "promote"
      ? buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules, viralBlock, promptCtx)
      : buildPrompt(subreddit, topic, mode, tone, persona, reaction, viralBlock, promptCtx);

    // Prepend the live thread block so it sits above the prompt builder's
    // own POST/REPLY section — the FRESH THREAD label tells the LLM to
    // prefer it over anything else.
    if (liveThreadBlock) {
      prompt = liveThreadBlock + "\n\n" + prompt;
    }

    // P2: Prepend SUB MEMORY block when we have distilled patterns for
    // the sub. Thread memory (prior drafts) is NO LONGER injected — it's
    // kept only for user inspection via the popup. Rationale: feeding
    // prior generations back into the prompt biases the model toward
    // its own past output rather than the actual conversation; sub
    // patterns + current page context are enough steer.
    let memoryInjected = { sub: false, thread: false };
    try {
      const subKey = (subreddit || "").replace(/^r\//, "").toLowerCase();
      const subProfile = subKey ? await getSubProfile(subKey) : null;
      const subBlock = formatSubMemoryBlock(subKey, subProfile, mode);
      if (subBlock) {
        prompt = subBlock + "\n\n" + prompt;
        memoryInjected.sub = true;
      }
    } catch (e) {
      console.warn("[memory] retrieval injection skipped:", e);
    }

    // Dual-AI: if a separate analyst provider is configured (Gemini saved
    // alongside the active provider), run a strategy pass first. This is
    // automatic now — no toggle. If only one provider is saved the
    // strategy task resolves to the active provider, so we skip the
    // analyst pass to avoid wasted calls.
    let usedDualAi = false;
    let dualAiError = "";
    const strategyCfg = await pickProviderForTask("strategy");
    const haveSeparateAnalyst = strategyCfg && strategyCfg.providerId !== activeCfg.providerId;
    if (haveSeparateAnalyst) {
      try {
        const strategy = await getDualAiStrategy(subreddit, topic, mode);
        prompt = [
          "=== STRATEGY BRIEF FROM ANALYST (follow this closely) ===",
          strategy,
          "=== END STRATEGY BRIEF ===",
          "",
          prompt,
        ].join("\n");
        usedDualAi = true;
      } catch (e) {
        dualAiError = e.message || "Analyst pass failed";
      }
    }

    const raw = await llmCall(prompt);
    let results = parseResults(raw, mode);

    // Deterministic safety net for direct-mode promote: the prompt
    // requires the URL on its own line, but multi-variant generation
    // sometimes drops it from one of the outputs. Walk the results and
    // append the URL if the LLM forgot — much more reliable than just
    // hoping the prompt is followed.
    if (flavor === "promote" && promoStyle === "direct" && project?.url) {
      const url = project.url;
      results = results.map((r) => {
        if (typeof r === "string") {
          return r.includes(url) ? r : r.trimEnd() + "\n" + url;
        }
        if (r && typeof r === "object" && typeof r.body === "string") {
          return r.body.includes(url)
            ? r
            : { ...r, body: r.body.trimEnd() + "\n" + url };
        }
        return r;
      });
    }

    // Increment generation counter
    await incrementGenerationCount();

    return { results, dualAi: usedDualAi, dualAiError, memoryInjected };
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
// Cross-post suggestions handler
// ============================================================

export async function handleCrossPost({ subreddit, topic, mode }) {
  try {
    if (!(await pickProviderForTask("generate"))) {
      return { error: "No AI provider configured. Open Settings and add an API key." };
    }

    const sub = subreddit.replace(/^r\//, "");
    const prompt = [
      `A user just created ${mode} content for r/${sub} about: "${topic.slice(0, 300)}"`,
      "",
      "Suggest 3-5 other subreddits where this same content (or a slightly adapted version) would do well.",
      "Only suggest real, active subreddits that actually exist and are relevant.",
      "",
      "Format: one subreddit per line, just the name without r/ prefix. Add a brief reason after a pipe |",
      "Example: mildlyinteresting | fits the casual observation vibe",
    ].join("\n");

    const raw = await llmCall(prompt);
    const suggestions = raw
      .split("\n")
      .map((l) => l.replace(/^\d+[\.\)]\s*/, "").replace(/^r\//, "").trim())
      .filter((l) => l.length > 0)
      .map((l) => {
        const parts = l.split("|");
        return {
          subreddit: parts[0]?.trim().replace(/^r\//, "") || l,
          reason: parts[1]?.trim() || "",
        };
      })
      .filter((s) => s.subreddit.length > 0 && s.subreddit.length < 30);

    return { suggestions };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ============================================================
// AI Improve handler — premium-gated rewrite of arbitrary text
// ============================================================

export async function handleAiImprove({ text, subreddit }) {
  try {
    const premium = await getPremiumStatus();
    if (!premium.isPremium) {
      return { error: "AI Improve is a Premium feature. Upgrade to unlock.", premiumRequired: true };
    }

    if (!(await pickProviderForTask("generate"))) {
      return { error: "No AI provider configured. Open Settings and add an API key." };
    }

    const sub = subreddit ? subreddit.replace(/^r\//, "") : "reddit";
    const prompt = [
      `Here's a Reddit ${sub ? "r/" + sub + " " : ""}comment/post that needs improvement:`,
      `"""`,
      text,
      `"""`,
      "",
      ANTI_AI_RULES,
      "",
      "Improve this text to sound more natural, engaging, and human-like while keeping the core message the same.",
      "Make it sound like a real redditor wrote it. Fix any AI-sounding phrases.",
      "Output ONLY the improved text, nothing else.",
    ].join("\n");

    const raw = await llmCall(prompt);
    return { improved: raw.trim() };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ============================================================
// Persona suggester — mines real Reddit voices + sub memory to propose
//                     personas the user could adopt. Splits suggestions
//                     into general (reply voices) and promote (maker
//                     voices) by bucketing source comments via PROMO_REGEX.
// ============================================================

// Buzzwords the suggester should NEVER use in persona descriptions —
// they describe corporate-marketing voice, not the casual Reddit register
// the user's brother Binay's anti-AI work targets. Validation strips any
// persona whose description leaks one of these.
const CORPORATE_DICTION = [
  "charismatic", "passionate", "dynamic", "innovative", "visionary",
  "thought leader", "thought-leader", "leverage", "synergy", "ecosystem",
  "comprehensive", "robust", "game-changer", "game changer", "paradigm",
  "savvy", "seasoned", "spearhead", "navigate", "unpack", "delve",
  "streamline", "facilitate", "expertise", "passion for", "love for",
  "deep dive", "elevate", "empower", "curate", "harness",
];

function descriptionLeaksCorporateDiction(desc) {
  const s = String(desc || "").toLowerCase();
  return CORPORATE_DICTION.some((w) => s.includes(w));
}

/** Pick the best, worst, and middle post from a sub via Reddit's top/week
 *  endpoint. Best = top[0]. Worst = bottom of the top-N pull (lowest-scoring
 *  item that still made it onto top/week — "this didn't land but isn't
 *  divisive"). Middle = the middle index. Returns up to 3 listings,
 *  fewer if the sub didn't return enough. */
async function fetchTierPosts(sub) {
  const top = await fetchSubredditPosts(sub, { sort: "top", limit: 15, timeFilter: "week" });
  if (!top || top.length === 0) return [];
  if (top.length === 1) return [{ tier: "BEST", listing: top[0] }];
  if (top.length === 2) return [
    { tier: "BEST", listing: top[0] },
    { tier: "WORST", listing: top[top.length - 1] },
  ];
  const mid = Math.floor(top.length / 2);
  return [
    { tier: "BEST",  listing: top[0] },
    { tier: "MID",   listing: top[mid] },
    { tier: "WORST", listing: top[top.length - 1] },
  ];
}

export async function handlePersonasSuggestFromMemory({ currentPost, currentSub } = {}) {
  if (!(await pickProviderForTask("generate"))) {
    return { ok: false, error: "Add an AI provider first." };
  }

  // Resolve the single source sub. Priority: explicit currentSub arg →
  // currentPost.sub → most-recently-studied sub. No fallback to "any sub" —
  // each persona is bound to ONE sub by design.
  let sub = (currentSub || currentPost?.sub || "").replace(/^r\//, "").toLowerCase();
  let subProfile = null;
  if (!sub) {
    const { [SUB_PROFILES_KEY]: profiles = {} } = await chrome.storage.local.get(SUB_PROFILES_KEY);
    const ranked = Object.values(profiles).sort((a, b) => (b.lastStudiedAt || 0) - (a.lastStudiedAt || 0));
    sub = ranked[0]?.sub || "";
    subProfile = ranked[0] || null;
  } else {
    subProfile = await getSubProfile(sub);
  }
  if (!sub) {
    return { ok: false, error: "No subreddit context. Visit a Reddit sub or thread first." };
  }

  // Mine the three tier posts (best / mid / worst from top-of-week).
  let tierPosts;
  try {
    tierPosts = await fetchTierPosts(sub);
  } catch (e) {
    return { ok: false, error: "Couldn't fetch posts for r/" + sub + ": " + (e?.message || e) };
  }
  if (!tierPosts.length) {
    return { ok: false, error: "r/" + sub + " returned no posts to mine." };
  }

  // For each tier post: fetch the thread and pull 3 high / 2 mid / 3 low
  // comments. The human reviews the suggested personas and saves only
  // the ones worth keeping — no machine-side filtering of the input.
  const tierBlocks = [];
  for (const tp of tierPosts) {
    let post, comments;
    try {
      ({ post, comments } = await fetchPost(sub, tp.listing.postId));
    } catch (e) {
      console.warn("[suggest] fetchPost failed for", tp.listing.postId, e?.message || e);
      continue;
    }
    const sampled = sampleCommentsByScore(comments, { hi: 3, mid: 2, lo: 3 });
    if (!sampled.length) continue;
    const lines = sampled.map((c) => {
      const bucket = (c.bucket || "MID").padEnd(4, " ");
      const body = String(c.body || "").replace(/\s+/g, " ").slice(0, 320);
      return `  [${bucket} ${c.score || 0}↑] u/${c.author || "?"}: ${body}`;
    }).join("\n");
    tierBlocks.push(
      `=== ${tp.tier} POST: "${(post?.title || "").slice(0, 120)}" (${tp.listing.score || 0}↑) ===\n${lines}`
    );
  }

  if (tierBlocks.length === 0) {
    return { ok: false, error: "Couldn't mine comments from r/" + sub + " posts." };
  }

  // Sub fingerprint from the prior study (if any). Helps the LLM anchor
  // age + slang routing in real culture instead of guessing.
  let fingerprint = "(not studied yet)";
  if (subProfile) {
    const ws = subProfile.writingStyle || {};
    const works = [...(subProfile.whatWorksForComments || []), ...(subProfile.whatWorks || [])]
      .slice(0, 3).map((w) => w.pattern).filter(Boolean);
    const openers = (subProfile.openerPatterns || []).slice(0, 3);
    fingerprint = [
      ws.tone?.length ? `Tone: ${ws.tone.join(", ")}` : "",
      ws.voice ? `Voice: ${ws.voice}` : "",
      works.length ? `What works: ${works.join(" · ")}` : "",
      openers.length ? `Openers: ${openers.join(" · ")}` : "",
    ].filter(Boolean).join("\n") || "(studied but minimal signal)";
  }

  // Build the prompt. The LLM gets 3 tier-anchored samples and produces
  // exactly 3 personas — one per tier — each with a SELF-CONTAINED voice
  // block tailored to the persona's age + this sub's culture. The voice
  // block replaces the old runtime register constants.
  const prompt = [
    `You analyse real Reddit comments from r/${sub} and produce exactly 3 distinct personas — one anchored to each post tier:`,
    `  - BEST tier persona: the voice that lands on this sub (high-upvote post + winning comments)`,
    `  - MID tier persona: the baseline voice of the sub (average post + neutral comments)`,
    `  - WORST tier persona: the voice that engages with low-traction content here (low post + the messier comments under it)`,
    ``,
    `Each persona is tied to r/${sub} ONLY. Do NOT generalise across subs.`,
    ``,
    `SUB SIGNATURE (from prior study):`,
    fingerprint,
    ``,
    `=== SAMPLES (3 posts × 3 high + 2 mid + 3 low comments) ===`,
    tierBlocks.join("\n\n"),
    `=== END SAMPLES ===`,
    ``,
    `>>> VOICE PHILOSOPHY (NON-NEGOTIABLE) <<<`,
    `Reddit is humans typing fast on phones. The persona you describe drives an LLM that will later generate replies, so the persona itself must read the same way the persona would write.`,
    ``,
    `Descriptions and quirks: CASUAL register.`,
    `- Sound like a redditor describing another redditor in DMs.`,
    `- Contractions intact. Lowercase ok. Fragments ok.`,
    `- Quirks = VOICE MECHANICS the LLM can imitate at the keystroke level, NOT personality adjectives:`,
    `    GOOD: "drops periods", "lowercase starts", "uses 'tbh' a lot", "writes in fragments", "double dashes never em dashes"`,
    `    BAD:  "charismatic", "warm", "passionate", "engaging" (vibes, not mechanics)`,
    ``,
    `BANNED diction (LinkedIn, not Reddit) — never in description, voice, quirks, or directives:`,
    `  charismatic, passionate, dynamic, innovative, visionary, savvy, seasoned, thought leader,`,
    `  leverage, synergy, ecosystem, comprehensive, robust, game-changer, paradigm, spearhead,`,
    `  deep dive, elevate, empower, curate, harness, "passion for", "love for X"`,
    ``,
    `AGE matters — it bounds slang the persona uses:`,
    `  - early 20s / gen-z → fr, ngl, lowkey, bruh, deadass, lol, mid, W/L, vibe`,
    `  - 25-35 / millennial → tbh, honestly, ngl, fwiw, kinda — NEVER fr, no cap, based, mid`,
    `  - 36-50 → casual conversational, no internet slang`,
    `  - 50+ → plain conversational, full sentences mostly`,
    `Adapt: if the sub itself skews gen-z but the persona is 35, write the voice block as "knows the sub's vibe without faking being a teen" — do NOT force 35yo into "fr fr".`,
    ``,
    `>>> VOICE FIELD (this REPLACES runtime register constants) <<<`,
    `Each persona MUST include a "voice" field: a multi-line block (4-7 short bullet lines) that tells the downstream LLM EXACTLY how to write as this persona on r/${sub}. Shape:`,
    `  "voice": "- write like [age descriptor] on r/${sub}\\n- ok slang: <list, age-appropriate>\\n- never: <slang or diction that doesn't fit>\\n- casing: lowercase default / sentence case / mixed\\n- swearing: none / light / heavy\\n- length feel: <fragments / short paragraphs / etc>"`,
    `The voice must match what the SAMPLES from r/${sub} actually sound like. Don't invent.`,
    ``,
    `Output a JSON array of EXACTLY 3 personas. Schema:`,
    `{`,
    `  "name": string,        // MAX 15 chars, 1-2 words, no leading "The"`,
    `  "description": string, // ONE casual sentence, Reddit-register, no corporate diction`,
    `  "age": string,         // "27" or "early 30s"`,
    `  "interests": string,   // 3-5 comma-separated`,
    `  "quirks": string,      // 1-3 VOICE MECHANICS (see above)`,
    `  "voice": string,       // MULTI-LINE bullet block as specified above. REQUIRED.`,
    `  "sub": "${sub}",       // ALWAYS this exact value`,
    `  "tier": "BEST" | "MID" | "WORST",  // which tier this persona was mined from`,
    `  "styles": [            // EXACTLY 4 stance/mood directives`,
    `    { "name": string, "directive": string },`,
    `    ...4 total...`,
    `  ]`,
    `}`,
    ``,
    `Style names: MAX 14 chars, 1-2 words. Directive: 10-30 words, behavior described (not a label).`,
    `  GOOD directive: "Agree warmly, share a related experience, end on a question that invites more."`,
    `  BAD directive: "agreement", "humor", "skeptical"`,
    ``,
    `OUTPUT ONLY the JSON array. No prose, no markdown fences.`,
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
    const firstBracket = s.indexOf("[");
    const lastBracket = s.lastIndexOf("]");
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      parsed = JSON.parse(s.slice(firstBracket, lastBracket + 1));
    }
  } catch (_) { parsed = null; }

  if (!Array.isArray(parsed)) return { ok: false, error: "Couldn't parse LLM response as an array." };

  const TIER_VALUES = new Set(["BEST", "MID", "WORST"]);
  const personas = parsed
    .filter((p) => p && p.name)
    // Hard-reject corporate diction in description OR voice block — they'd
    // poison the downstream prompt with the exact phrases anti-AI tries to
    // suppress.
    .filter((p) => !descriptionLeaksCorporateDiction(p.description))
    .filter((p) => !descriptionLeaksCorporateDiction(p.voice))
    // Hard-require non-empty voice. This IS the new register field.
    .filter((p) => p.voice && String(p.voice).trim().length >= 30)
    .map((p) => {
      const styles = Array.isArray(p.styles)
        ? p.styles.slice(0, 4).map((st) => ({
            name: String(st?.name || "").slice(0, 14),
            directive: String(st?.directive || "").slice(0, 320),
          })).filter((st) => st.name && st.directive && st.directive.trim().split(/\s+/).length >= 3)
        : [];
      return {
        name: String(p.name).slice(0, 15),
        description: String(p.description || "").slice(0, 240),
        age: String(p.age || "").slice(0, 40),
        interests: String(p.interests || "").slice(0, 160),
        quirks: String(p.quirks || "").slice(0, 240),
        voice: String(p.voice).slice(0, 800),
        sub,  // single source-of-truth: this persona belongs to this sub
        tier: TIER_VALUES.has(p.tier) ? p.tier : "MID",
        styles,
      };
    })
    // Reject personas with zero usable styles — UI would show a dead chip.
    .filter((p) => p.styles.length > 0)
    .slice(0, 6);

  return { ok: true, personas, sub };
}
