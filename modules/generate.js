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
// Voice + anti-AI rules — split into two concerns
// ============================================================
//
// ANTI_AI_RULES is universal infrastructure — always included regardless
// of persona, profile, or mode. It encodes the LLM tells that get flagged
// instantly by readers (em dashes, "Not X but Y", corporate vocab, etc.)
// and the positive writing principles that defeat them.
//
// DEFAULT_VOICE is the baseline Reddit voice (casual gen-z/millennial
// slang) — used when no persona is picked. A picked persona's voice
// description takes over and DEFAULT_VOICE is suppressed to avoid the
// stacked-voice contradiction (persona "Pitcher" + slang dump = mess).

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

// Gen-z slang register — only injected when persona.age <= 30. Older
// personas keep a casual register (lowercase + fragments) without the
// slang vocab. Picked via voiceBlockForPersona().
export const DEFAULT_VOICE = [
  "VOICE (gen-z casual Reddit register):",
  "- Write like a gen z / young millennial redditor typing on their phone.",
  "- Use slang naturally where it fits: fr, ngl, lowkey, highkey, imo, bruh, deadass, tbh, lol, lmao, based, mid, W, L, vibe, bet, sus, ratio.",
  "- Lowercase by default. Capitalize only for emphasis.",
  "- Sentence fragments are fine: \"honestly same.\" \"bro what.\" \"not even close lol\".",
  "- Skip periods at sentence ends sometimes.",
  "- Light swearing OK (hell, damn, wtf, bs) if the subreddit vibes with it.",
  "- Match the subreddit's culture.",
].join("\n");

// Mid-age register (31-45): casual but without the heavy gen-z slang.
export const CASUAL_VOICE = [
  "VOICE (casual Reddit register):",
  "- Conversational tone, lowercase fine.",
  "- Sentence fragments OK. Contractions normal.",
  "- No gen-z slang (skip fr/ngl/lowkey/etc).",
  "- Match the subreddit's culture.",
].join("\n");

/** Pick the right voice register block based on persona.age. Older
 *  personas don't need a slang dump — they already have voice rules in
 *  their own description/quirks. ANTI_AI_RULES is applied universally
 *  elsewhere, so this is just the OPTIONAL register layer.
 *
 *  Rules:
 *    age max ≤ 30  → gen-z slang block (DEFAULT_VOICE)
 *    31-45         → casual register, no slang (CASUAL_VOICE)
 *    > 45 or no age → no register block at all (ANTI_AI_RULES only)
 *
 *  When a persona is picked, this CAN be suppressed entirely by passing
 *  hasPersona=true — the persona's quirks describe the voice. Useful
 *  when the persona is highly specific and we want it to dominate.
 */
export function voiceBlockForPersona(persona) {
  const ageStr = persona?.age || "";
  const nums = ageStr.match(/\d+/g) || [];
  const maxAge = nums.length ? Math.max(...nums.map(Number)) : null;
  if (maxAge === null) return "";   // no age → no register injection
  if (maxAge <= 30) return DEFAULT_VOICE;
  if (maxAge <= 45) return CASUAL_VOICE;
  return ""; // mature voice — only ANTI_AI_RULES applies
}

// Legacy alias for callers that still import HUMAN_VOICE_RULES — composed
// from the two new constants so behavior matches the old block. Will be
// removed once all callers move to ANTI_AI_RULES + DEFAULT_VOICE.
export const HUMAN_VOICE_RULES = ANTI_AI_RULES + "\n\n" + DEFAULT_VOICE;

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

export function buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules, viralBlock = "") {
  const sub = (subreddit || "").replace(/^r\//, "");
  const base = buildPrompt(subreddit, topic, mode, tone, persona, "", viralBlock);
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

export function buildPrompt(subreddit, topic, mode, tone, persona, reaction, viralBlock = "") {
  const sub = subreddit.replace(/^r\//, "");

  // Viral context is injected as its own block, separate from the POST block.
  // This is "here's what's hot on the sub for tone reference" — distinct from
  // "here's the specific post you're responding to". Wrapped in a clear
  // pre-block label so the LLM never confuses the two.
  const viralSection = viralBlock ? viralBlock + "\n\nThe titles above are community reference, NOT the post you're responding to. Use them only to match the sub's tone, length, and hook style.\n" : "";

  // Detect refinement instruction
  const refineMatch = topic.match(/\[REFINEMENT\]:\s*([\s\S]+?)$/);
  const refinement = refineMatch ? refineMatch[1].trim() : "";
  const cleanedTopic = refineMatch
    ? topic.replace(/\n*\[REFINEMENT\]:\s*[\s\S]+?$/, "").trim()
    : topic;

  // Detect if user is the OP
  const isUserOP = cleanedTopic.includes("[YOU ARE THE OP OF THIS POST]");
  const cleanTopic = cleanedTopic
    .replace(/\n*\[YOU ARE THE OP OF THIS POST\]\n*/g, "\n")
    .trim();

  // Detect all-comments context (full conversation on the post)
  const allCommentsMatch = cleanTopic.match(
    /\[ALL COMMENTS ON THIS POST[^\]]*\]:([\s\S]*?)--- end of all comments ---/
  );
  const allCommentsContext = allCommentsMatch ? allCommentsMatch[1].trim() : "";
  const topicNoAllComments = cleanTopic
    .replace(
      /\n*\[ALL COMMENTS ON THIS POST[^\]]*\]:[\s\S]*?--- end of all comments ---\n*/g,
      "\n"
    )
    .trim();

  // Detect thread context (supports both old and new label format)
  const threadMatch = topicNoAllComments.match(
    /\[(?:DIRECT )?THREAD CONTEXT[^\]]*\]:([\s\S]*?)--- end of thread context ---/
  );
  const threadContext = threadMatch ? threadMatch[1].trim() : "";
  const topicNoThread = topicNoAllComments
    .replace(
      /\n*\[(?:DIRECT )?THREAD CONTEXT[^\]]*\]:[\s\S]*?--- end of thread context ---\n*/g,
      "\n"
    )
    .trim();

  // Detect pre-analyzed comment metadata (sentiment + type from popup)
  const analysisMatch = topicNoThread.match(
    /\[COMMENT ANALYSIS:\s*sentiment=(\w+),\s*type=([^\]]+)\]/
  );
  const commentSentiment = analysisMatch ? analysisMatch[1] : "";
  const commentTypes = analysisMatch ? analysisMatch[2].split("+") : [];
  const topicNoAnalysis = topicNoThread
    .replace(/\n*\[COMMENT ANALYSIS:[^\]]*\]\n*/g, "\n")
    .trim();

  // Detect reply target
  const replyMatch = topicNoAnalysis.match(
    /\[REPLY TO THIS COMMENT(?: by (u\/\S+)(?: \((\w+)\))?)?\]:\s*([\s\S]+?)$/
  );
  const isReply = !!replyMatch;
  const replyAuthor = replyMatch ? replyMatch[1] || "someone" : "";
  const replyRole = replyMatch ? replyMatch[2] || "commenter" : "";
  const replyTarget = replyMatch ? replyMatch[3].trim() : "";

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
  //   ANTI_AI_RULES — always on (universal anti-AI floor)
  //   Register block — selected by persona age (gen-z / casual / none)
  // When a persona is picked, its quirks describe the voice mechanics,
  // so the register block is suppressed entirely. When no persona, fall
  // back to gen-z register (the historic default).
  const register = persona ? voiceBlockForPersona(persona) : DEFAULT_VOICE;
  const voiceBlock = register
    ? ANTI_AI_RULES + "\n\n" + register
    : ANTI_AI_RULES;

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

  // ===== Comment mode =====
  if (isReply && isUserOP) {
    const postContext = topicNoAnalysis.replace(replyMatch[0], "").trim();
    const allCommentsBlock = allCommentsContext
      ? `\nALL COMMENTS ON THIS POST (read ALL of these to understand the full conversation before replying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    const threadBlock = threadContext
      ? `\nDIRECT THREAD CONTEXT (parent comments in the reply chain above the comment you're replying to):\n"""\n${threadContext}\n"""\n`
      : "";
    const energyRuleOP = hasUserTone
      ? "Use the user's selected tone — overrides energy matching."
      : "Match their energy: nice = nice back, rude = clap back, sarcasm = banter, trolling = one-liner roast. Never be nice to rude or rude to nice.";
    return [
      `You are the OP on r/${sub}. This is YOUR post and someone commented on it.`,
      extras,
      ``,
      viralSection,
      `YOUR POST: ${postContext}`,
      allCommentsBlock,
      threadBlock,
      `COMMENT by ${replyAuthor} ${replyRole === "OP" ? "(your own earlier comment)" : "(a commenter)"}:`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "Before writing: read the whole thread; identify their stance (agree/disagree/neutral) and intent (asking/advising/joking/correcting/trolling). Never question someone who's clearly agreeing with you.",
      energyRuleOP,
      "",
      voiceBlock,
      "",
      "OP REPLY RULES:",
      "- You wrote the post — respond with authority on your own topic.",
      "- If they agree: validate, build on their point, bond.",
      "- If they shared code: actually engage with it.",
      "- If they asked: answer with specifics from your experience.",
      "- 1-4 sentences. Longer only when technical content needs it.",
      "- Don't start with \"Thanks for your comment\" / \"I appreciate\".",
      "",
      "Give me exactly 3 reply options — each a DIFFERENT approach:",
      "1. Agree/build (if they support you) or defend (if they disagree).",
      "2. Share more of your experience or add new context.",
      "3. Shorter/punchier — funny, grateful, or a quick one-liner.",
      "Number them 1-3. Nothing else.",
    ].join("\n");
  }

  if (isReply) {
    const postContext = topicNoAnalysis.replace(replyMatch[0], "").trim();
    const allCommentsBlock = allCommentsContext
      ? `\nALL COMMENTS ON THIS POST (read ALL of these to understand the full conversation and what everyone is saying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    const threadBlock = threadContext
      ? `\nDIRECT THREAD CONTEXT (parent comments in the reply chain above the comment you're replying to):\n"""\n${threadContext}\n"""\n`
      : "";
    const energyRule = hasUserTone
      ? "Use the user's selected tone — overrides energy matching."
      : "Match their energy: nice = nice back, rude = clap back, sarcasm = banter, trolling = one-liner roast. Never be nice to rude or rude to nice.";
    return [
      `You're scrolling r/${sub} and you see this comment. Write a reply like a real person would.`,
      extras,
      viralSection,
      `The post is about: ${postContext}`,
      allCommentsBlock,
      threadBlock,
      `Comment by ${replyAuthor} ${replyRole === "OP" ? "(they are the OP)" : ""}:`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "Before writing: read the thread; identify their stance (agree/disagree/neutral) and intent (helping/asking/correcting/joking/trolling); decide if they're right or wrong. Never question someone clearly agreeing.",
      energyRule,
      "",
      voiceBlock,
      "",
      "REPLY RULES:",
      "- If they posted code: engage with the actual code, not \"nice code\".",
      "- If they're wrong: correct them. If rude about being wrong: roast them for it.",
      "- If they're right and helpful: acknowledge naturally, add your own experience.",
      "- Respond to specific content, not the general vibe.",
      "- 1-4 sentences. Longer only when technical content needs it.",
      "- Don't start with \"Great point!\" / \"This!\" / \"Absolutely!\".",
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
      ? `\nOTHER COMMENTS ON YOUR POST (read these to know what people are saying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    return [
      `You are the ORIGINAL POSTER (OP) on r/${sub}. This is YOUR post. You want to drop a comment on your own post.`,
      extras,
      ``,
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
      "- What useful thing can you add as the OP that you didnt say in the original post?",
      "",
      voiceBlock,
      "",
      "OP COMMENT RULES:",
      "- Add something NEW — extra context, a follow-up, a clarification, an update, a reaction to the thread",
      "- Dont repeat whats already in the post",
      "- Keep it natural. 1-4 sentences each",
      "",
      "Give me exactly 3 comment options, numbered 1-3. nothing else.",
    ].join("\n");
  }

  // General comments on someone else's post
  const generalCommentsBlock = allCommentsContext
    ? `\nOTHER COMMENTS ON THIS POST (read these to understand what people are saying — dont repeat what others already said):\n"""\n${allCommentsContext}\n"""\n`
    : "";
  const energyMatchGeneral = hasUserTone
    ? "- YOUR TONE: Follow the user's selected tone (see above). This overrides energy matching."
    : "- MATCH THE ENERGY: if the post is wholesome → be warm. if its a rant → empathize or push back. if its funny → be funny back. if its a bad take → call it out. READ THE ROOM.";
  return [
    `You're a real person browsing r/${sub} and you see this post. Drop a comment like you normally would.`,
    extras,
    ``,
    viralSection,
    `POST:`,
    `"""`,
    topicNoAnalysis,
    `"""`,
    generalCommentsBlock,
    "",
    "ANALYZE THE POST FIRST:",
    "- What kind of post is this? (question, rant, tutorial, meme, code, showcase, discussion, help request, rage bait, hot take, flex?)",
    "- Does it contain code? If yes — what language, what does it do, is it correct?",
    "- Is the person right or wrong about what they're saying?",
    energyMatchGeneral,
    "- What would a real person with relevant experience actually comment?",
    "",
    voiceBlock,
    "",
    "COMMENT RULES:",
    "- React to the SPECIFIC content, not just the general vibe",
    "- If there's CODE: engage with the code. suggest an improvement, point out a bug",
    "- If there's a QUESTION: actually answer it with real info",
    "- If they're WRONG: correct them. if they're RIGHT: agree and add something",
    "- Mix em up: one technical/specific, one casual reaction, one adding your own experience",
    "- 1-4 sentences each. longer if the post has technical content worth engaging with",
    "- Dont start every comment with 'I'. mix up how you open",
    "- No emojis unless r/" + sub + " actually uses them",
    "",
    "Give me exactly 3 comments, numbered 1-3. nothing else.",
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

export async function handleGenerate({ subreddit, topic, mode, tone, personaId, reaction, flavor, promoStyle, projectId, threadId, threadPost }) {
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
    // without it the generation has no voice signal and would fall back to
    // generic DEFAULT_VOICE, which is the kind of silent fallback we
    // explicitly forbid. Reject the call so the UI surfaces the gap.
    if (!personaId) {
      return { error: "Pick a persona before generating.", noPersona: true };
    }
    const { personas = [] } = await chrome.storage.local.get("personas");
    const persona = personas.find((p) => p.id === personaId) || null;
    if (!persona) {
      return { error: "Selected persona not found. Pick another and try again.", noPersona: true };
    }
    // Mood (reaction directive) is required for modes that surface the
    // persona stance picker — comment + fullpost. Without it the persona
    // has no specific instruction for THIS reply; we'd silently generate
    // a generic "in-character" output, which is exactly the fallback
    // pattern we forbid.
    const moodRequired = mode === "comment" || mode === "fullpost";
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
    let liveThreadBlock = "";
    if (mode === "comment" && threadPost?.url) {
      try {
        const postId = extractPostIdFromUrl(threadPost.url);
        const subKey = (subreddit || "").replace(/^r\//, "").toLowerCase();
        if (postId && subKey) {
          const { post, comments } = await fetchPost(subKey, postId);
          const compressed = await compressThread({
            postBody: post?.selftext || "",
            parentChain: [],
            comments: comments || [],
          });
          liveThreadBlock = formatLiveThreadBlock(compressed, post?.title || threadPost.title || "");
        }
      } catch (e) {
        console.warn("[generate] live thread fetch failed:", e?.message || e);
      }
    }

    // Hot posts as a viral-context block. Always include for posts; for
    // comments, only include when the live thread is short enough that
    // adding ~10 titles won't crowd out the actual conversation context.
    let viralBlock = "";
    const includeViral = mode !== "comment" || liveThreadBlock.length < 1000;
    if (includeViral) {
      try {
        const hotPosts = await fetchHotPosts(subreddit);
        viralBlock = formatHotPostsBlock(
          (subreddit || "").replace(/^r\//, ""),
          hotPosts
        );
      } catch (_) { /* no-op */ }
    }

    let prompt = flavor === "promote"
      ? buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules, viralBlock)
      : buildPrompt(subreddit, topic, mode, tone, persona, reaction, viralBlock);

    // Prepend the live thread block so it sits above the prompt builder's
    // own "Here's the post you're responding to" section — the FRESH
    // THREAD label tells the LLM to prefer it over anything else.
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
      HUMAN_VOICE_RULES,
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

export async function handlePersonasSuggestFromMemory({ currentPost } = {}) {
  if (!(await pickProviderForTask("generate"))) {
    return { ok: false, error: "Add an AI provider first." };
  }

  const { [SUB_PROFILES_KEY]: profiles = {} } =
    await chrome.storage.local.get(SUB_PROFILES_KEY);

  // Pick top 3 subs by most-recently-studied — fresh data wins. We mine
  // raw comments from 2 of them; the rest just contribute fingerprint
  // context to the prompt without extra network cost.
  const subs = Object.values(profiles)
    .sort((a, b) => (b.lastStudiedAt || 0) - (a.lastStudiedAt || 0))
    .slice(0, 3);

  // No sub memory yet, BUT we might still be on a Reddit post — in
  // which case current-page comments alone are enough to suggest at
  // least one persona. So only hard-fail when we have nothing at all.
  const haveCurrentPost = !!(currentPost && Array.isArray(currentPost.comments) && currentPost.comments.length);
  if (subs.length === 0 && !haveCurrentPost) {
    return { ok: false, error: "No sub memory yet, and not on a Reddit post. Visit a Reddit sub or open a thread first." };
  }

  // Mine real Reddit voices via reddit-api.js. For each of the top 2
  // subs by recency, fetch 2 hot posts and pull a diversity sample of
  // their threads (HIGH/MIDDLE/LOW). Bucket by PROMO_REGEX so general
  // vs promote personas come from comments that actually match each kind.
  const promoSamples   = [];
  const generalSamples = [];

  function pushSample(bucket, sub, postTitle, comments) {
    if (!comments.length) return;
    bucket.push({ sub, postTitle, comments });
  }

  let mined = 0;
  for (const s of subs.slice(0, 2)) {
    let listings;
    try {
      listings = await fetchSubredditPosts(s.sub, { sort: "hot", limit: 2 });
    } catch (e) {
      console.warn("[suggest] fetchSubredditPosts failed for", s.sub, e?.message || e);
      continue;
    }
    for (const listing of (listings || [])) {
      let post, comments;
      try {
        ({ post, comments } = await fetchPost(s.sub, listing.postId));
      } catch (e) {
        console.warn("[suggest] fetchPost failed for", listing.postId, e?.message || e);
        continue;
      }
      const sampled = sampleCommentsByScore(comments, { hi: 4, mid: 2, lo: 0 });
      if (!sampled.length) continue;
      mined += sampled.length;
      const promo   = sampled.filter((c) => looksLikePromotion(c.body));
      const general = sampled.filter((c) => !looksLikePromotion(c.body));
      pushSample(promoSamples,   s.sub, post.title, promo);
      pushSample(generalSamples, s.sub, post.title, general);
    }
  }
  console.log("[suggest] mined", mined, "real comments from", subs.slice(0, 2).map(s => s.sub).join(", "));

  if (haveCurrentPost) {
    const cur = currentPost.comments.slice(0, 8).map((c) => ({
      author: c.author || "?",
      body: String(c.text || c.body || "").slice(0, 600),
      score: c.score || 0,
    }));
    pushSample(promoSamples,   currentPost.sub || "", currentPost.title || "(this thread)", cur.filter((c) => looksLikePromotion(c.body)));
    pushSample(generalSamples, currentPost.sub || "", currentPost.title || "(this thread)", cur.filter((c) => !looksLikePromotion(c.body)));
  }

  // Cap each bucket to ~6 comments total to keep the prompt manageable.
  function capBucket(bucket, max) {
    let count = 0;
    return bucket
      .map((s) => {
        if (count >= max) return null;
        const room = max - count;
        const slice = s.comments.slice(0, room);
        count += slice.length;
        return { ...s, comments: slice };
      })
      .filter(Boolean);
  }
  const promoCapped   = capBucket(promoSamples, 6);
  const generalCapped = capBucket(generalSamples, 6);

  const fingerprint = subs.map((s) => {
    const ws = s.writingStyle || {};
    const works = [...(s.whatWorksForComments || []), ...(s.whatWorks || [])]
      .slice(0, 3).map((w) => w.pattern).filter(Boolean);
    const openers = (s.openerPatterns || []).slice(0, 3);
    return [
      `=== r/${s.sub} (studied ${s.studiedPostCount || 0} posts) ===`,
      ws.tone?.length ? `Tone: ${ws.tone.join(", ")}` : "",
      ws.voice ? `Voice: ${ws.voice}` : "",
      works.length ? `What works: ${works.join(" · ")}` : "",
      openers.length ? `Openers: ${openers.join(" · ")}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n\n");

  function fmtBucket(label, buckets) {
    if (buckets.length === 0) return `${label}\n(none found)`;
    const blocks = buckets.map((s) => {
      const lines = s.comments.map((c) =>
        `  · u/${c.author} (${c.score}↑): ${String(c.body || "").replace(/\s+/g, " ").slice(0, 320)}`
      ).join("\n");
      return `r/${s.sub} — "${(s.postTitle || "").slice(0, 100)}":\n${lines}`;
    }).join("\n\n");
    return `${label}\n${blocks}`;
  }

  // Anti-AI / anti-corporate guardrails baked in. The personas drive the
  // generator's voice, so their descriptions/quirks MUST themselves match
  // the casual Reddit register the anti-AI block enforces downstream —
  // otherwise the persona contradicts the rules and the LLM gets confused.
  const prompt = [
    `You analyse real Reddit comments and suggest distinct "personas" — character archetypes the user could adopt when replying or pitching. Two kinds:`,
    `  - kind: "general" → reply voices for replying to other comments`,
    `  - kind: "promote" → maker voices for pitching their own project`,
    ``,
    `COMMUNITY SIGNATURES (from past study of these subs):`,
    fingerprint || "(none)",
    ``,
    fmtBucket("REAL PROMOTIONAL COMMENTS (people pitching their stuff — mine these for promote-kind archetypes):", promoCapped),
    ``,
    fmtBucket("REAL GENERAL COMMENTS (regular replies — mine these for general-kind archetypes):", generalCapped),
    ``,
    `TASK:`,
    `- From GENERAL comments: identify 2-3 distinct "kind": "general" personas.`,
    `- From PROMOTIONAL comments: identify 1-2 distinct "kind": "promote" personas. If the promotional bucket is empty, omit promote personas — do NOT invent them.`,
    `- Each persona must feel like an archetype you observed in the actual comments, not a generic LinkedIn character.`,
    `- Span different angles — do not propose 4 versions of the same person.`,
    ``,
    `>>> VOICE PHILOSOPHY (NON-NEGOTIABLE) <<<`,
    `Reddit comments are written by humans typing fast on their phone. The personas you describe drive an LLM that will later generate replies, so the persona itself must read the same way the persona would write.`,
    ``,
    `WRITE descriptions and quirks in CASUAL register:`,
    `- Sound like a redditor describing another redditor in DMs.`,
    `- Contractions everywhere ("doesn't", "they're"). Apostrophes intact.`,
    `- Lowercase ok. Fragments ok. One short sentence beats two long ones.`,
    `- Quirks must be VOICE MECHANICS the LLM can imitate at the keystroke level, not personality adjectives. E.g.:`,
    `    GOOD quirks: "drops periods at end of sentences", "starts replies lowercase", "uses 'lol' sparingly", "writes in fragments", "says 'tbh' a lot", "double dashes instead of em dashes"`,
    `    BAD quirks: "charismatic", "supportive", "passionate", "engaging", "warm" (these are vibes, not mechanics)`,
    ``,
    `BANNED in descriptions, quirks, and style directives — these are LinkedIn diction, not Reddit:`,
    `  charismatic, passionate, dynamic, innovative, visionary, savvy, seasoned, thought leader, leverage, synergy, ecosystem, comprehensive, robust, game-changer, paradigm, spearhead, deep dive, elevate, empower, curate, harness, "passion for", "love for X"`,
    `If you catch yourself reaching for any of these, REWRITE that sentence using concrete Reddit-flavored language (what they DO, not what they ARE).`,
    ``,
    `AGE matters: it routes the slang block downstream.`,
    `  - "23" / "early 20s" / "gen-z" → ok to use casual slang in quirks (lol, fr, ngl, vibe, mid, slaps).`,
    `  - "35" / "mid 30s" / "millennial" → NO gen-z slang in quirks; use casual but adult diction ("kinda", "honestly", "tbh", "ngl" is fine, "vibe"/"mid"/"slaps" is not).`,
    `  - "55+" → no internet slang at all; just plain conversational.`,
    `Set age as a number or compact phrase like "32" or "early 30s".`,
    ``,
    `Output a JSON array. Each item:`,
    `{`,
    `  "name": string,        // STRICT MAX 15 chars, 1-2 words, no leading "The"`,
    `  "kind": "general" | "promote",`,
    `  "description": string, // ONE casual sentence describing the person. Reddit-register. No corporate diction.`,
    `  "age": string,         // "27" or "early 30s" — drives slang routing`,
    `  "interests": string,   // 3-5 comma-separated, concrete things they care about`,
    `  "quirks": string,      // 1-3 VOICE MECHANICS the LLM can imitate (see GOOD quirks above)`,
    `  "fitsSubs": string[],  // sub names from the signatures above`,
    `  "styles": [            // EXACTLY 4`,
    `    { "name": string, "directive": string, "promo"?: "subtle"|"story"|"direct"|"question" },`,
    `    ...4 total...`,
    `  ]`,
    `}`,
    ``,
    `STRICT NAMING RULES (chip-sized UI):`,
    `- persona "name": MAX 15 chars, 1-2 words, no leading "The". Examples: "Tired Dev", "Pitch Bro", "Skeptic Sara", "Burnt Builder".`,
    `- style "name": MAX 14 chars, 1-2 words. Examples: "Vibe agree", "Dry quip", "Hot take", "Hard pass", "Pitch direct".`,
    `Shorten names that exceed the cap before emitting JSON.`,
    ``,
    `STRICT DIRECTIVE RULE — directives are the LLM's actual reply instruction, NOT a label:`,
    `- "directive": 1-2 sentences (10-30 words) describing exactly what the reply should DO. Tell the LLM what to write, not what category it belongs to.`,
    `- Good: "Agree warmly, share your own related experience, end on a question that invites more."`,
    `- Good: "Pick at one weak claim with a dry quip — don't be mean, just unimpressed."`,
    `- Bad: "agreement", "humor", "skeptical" — too short, no behavior described.`,
    `Set "promo" on EVERY style for "promote" personas. Omit "promo" on "general" personas' styles.`,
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

  const PROMO_VALUES = new Set(["subtle", "story", "direct", "question"]);
  const personas = parsed
    .filter((p) => p && p.name)
    // Hard-reject personas whose description leaks corporate diction —
    // they'd contaminate the downstream prompt with the exact phrases
    // the anti-AI block tries to suppress.
    .filter((p) => !descriptionLeaksCorporateDiction(p.description))
    .map((p) => {
      const kind = p.kind === "promote" ? "promote" : "general";
      const styles = Array.isArray(p.styles)
        ? p.styles.slice(0, 4).map((st) => {
            const base = {
              name: String(st?.name || "").slice(0, 14),
              directive: String(st?.directive || "").slice(0, 320),
            };
            if (kind === "promote" && PROMO_VALUES.has(st?.promo)) base.promo = st.promo;
            return base;
          }).filter((st) => st.name && st.directive && st.directive.trim().split(/\s+/).length >= 3)
        : [];
      return {
        name: String(p.name).slice(0, 15),
        kind,
        description: String(p.description || "").slice(0, 240),
        age: String(p.age || "").slice(0, 40),
        interests: String(p.interests || "").slice(0, 160),
        quirks: String(p.quirks || "").slice(0, 240),
        fitsSubs: Array.isArray(p.fitsSubs) ? p.fitsSubs.slice(0, 5).map((s) => String(s).slice(0, 40)) : [],
        styles,
      };
    })
    // Require ≥1 valid style — a persona with zero usable directives is
    // dead weight in the UI.
    .filter((p) => p.styles.length > 0)
    .slice(0, 6);

  return { ok: true, personas, promoFound: promoCapped.length > 0 };
}
