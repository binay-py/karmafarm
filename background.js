// ===== LLM API Service Worker — v3.0 =====

const DEFAULT_MODEL = "llama-3.3-70b-versatile";
const DEFAULT_API_URL = "https://api.groq.com/openai/v1/chat/completions";

// ===== Tone Instructions Map (Feature #1) =====
const TONE_INSTRUCTIONS = {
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

// ===== Premium Constants =====
const FREE_DAILY_LIMIT = 15;

// ===== Message Dispatcher (Step 1) =====
const MESSAGE_HANDLERS = {
  generate: handleGenerate,
  getTrending: handleGetTrending,
  crossPost: handleCrossPost,
  aiImprove: handleAiImprove,
  bulkGenerate: handleBulkGenerate,
  getPremiumStatus: handleGetPremiumStatus,
  validateLicense: handleValidateLicense,
  setPostReminder: handleSetPostReminder,
  openPopupWithIntent: handleOpenPopupWithIntent,
  completeSubmission: handleCompleteSubmission,
  getSubredditRules: handleGetSubredditRules,
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[msg.type];
  if (handler) {
    handler(msg).then(sendResponse);
    return true; // keep channel open for async response
  }
});

// ===== Open Popup with Intent (Phase 1) =====
// Stash an intent from a Reddit-page trigger, then try to open the popup.
// chrome.action.openPopup() requires Chrome 127+ and a user gesture. The click
// in the content script counts as a gesture; if the API isn't available or
// fails, we badge the action so the user knows to click the extension icon.
async function handleOpenPopupWithIntent({ intent }) {
  try {
    if (!intent || typeof intent !== "object") {
      return { success: false, error: "missing intent" };
    }
    await chrome.storage.session.set({ activeIntent: intent });

    if (typeof chrome.action?.openPopup === "function") {
      try {
        await chrome.action.openPopup();
        clearActionBadge();
        return { success: true };
      } catch (err) {
        // user-gesture timeout / unsupported context — fall through to badge
      }
    }

    setActionBadge("!");
    return { success: false, fallback: "badge" };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

function setActionBadge(text) {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color: "#ff4500" });
  } catch (_) {}
}

function clearActionBadge() {
  try { chrome.action.setBadgeText({ text: "" }); } catch (_) {}
}

// ===== Subreddit Rules Fetch + Cache (Phase 4) =====
// Reddit exposes per-sub rules at /r/<sub>/about/rules.json — public, no auth.
// Cache for 24h in chrome.storage.local under subRulesCache[sub.toLowerCase()].
const RULES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SELF_PROMO_HEURISTIC = /(self[\s-]?promot|advertis|advertising|spam|9\s*:\s*1|9\s*-\s*1)/i;

async function handleGetSubredditRules({ subreddit, force }) {
  try {
    const sub = (subreddit || "").replace(/^r\//, "").toLowerCase();
    if (!sub) return { success: false, error: "missing subreddit" };

    const { subRulesCache = {} } = await chrome.storage.local.get("subRulesCache");
    const cached = subRulesCache[sub];
    if (!force && cached && Date.now() - cached.fetchedAt < RULES_CACHE_TTL_MS) {
      return { success: true, rules: cached.rules, cached: true };
    }

    const url = `https://www.reddit.com/r/${encodeURIComponent(sub)}/about/rules.json`;
    const res = await fetch(url, { credentials: "omit" });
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

// ===== Complete Submission (Phase 3) =====
// Called by triggers.js when a freshly-rendered comment by the logged-in user
// is detected on a Reddit page. Match it to the pendingSubmission staged by
// the popup right before write-back, and upgrade the corresponding history
// entry to status: "posted".
async function handleCompleteSubmission({ result }) {
  try {
    if (!result || !result.redditId) return { success: false, error: "missing result" };

    const session = await chrome.storage.session.get("pendingSubmission");
    const pending = session.pendingSubmission;
    if (!pending) return { success: false, error: "no pending submission" };

    const STALE_MS = 90 * 1000;
    if (Date.now() - (pending.stagedAt || 0) > STALE_MS) {
      await chrome.storage.session.remove("pendingSubmission");
      return { success: false, error: "stale pending submission" };
    }

    if (pending.expectedSubreddit &&
        result.subreddit &&
        pending.expectedSubreddit.toLowerCase() !== result.subreddit.toLowerCase()) {
      return { success: false, error: "subreddit mismatch" };
    }

    const { history = [] } = await chrome.storage.local.get("history");
    const entry = history.find((h) => h.id === pending.submissionId);
    if (!entry) {
      await chrome.storage.session.remove("pendingSubmission");
      return { success: false, error: "history entry vanished" };
    }

    entry.status = "posted";
    entry.finalContent = result.finalContent || entry.finalContent || entry.text;
    entry.redditId = result.redditId;
    entry.permalink = result.permalink;
    entry.postedAt = result.postedAt || Date.now();

    await chrome.storage.local.set({ history });
    await chrome.storage.session.remove("pendingSubmission");
    // Kick off score polling — first tick fires after ~1 min.
    ensureScorePollAlarm();
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

// ===== Generate Handler (extended with tone/persona/reaction/refinement) =====
async function handleGenerate({ subreddit, topic, mode, tone, personaId, reaction, flavor, promoStyle, projectId }) {
  try {
    const { apiKey, model, apiUrl, apiProvider } = await getSettings();
    const isLocal = apiProvider === "ollama" || apiProvider === "lmstudio";

    if (!apiKey && !isLocal) {
      return {
        error:
          "No API key set. Go to Settings (right-click extension icon → Options) to enter your API key.",
      };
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

    // Load persona if selected
    let persona = null;
    if (personaId) {
      const { personas = [] } = await chrome.storage.local.get("personas");
      persona = personas.find((p) => p.id === personaId) || null;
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

    let prompt = flavor === "promote"
      ? buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules)
      : buildPrompt(subreddit, topic, mode, tone, persona, reaction);

    // Dual AI: Get strategy from Gemini first, inject into prompt
    const dualAi = await getDualAiSettings();
    let usedDualAi = false;
    let dualAiError = "";
    if (dualAi.enabled && dualAi.geminiKey) {
      try {
        const strategy = await getDualAiStrategy(dualAi.geminiKey, dualAi.geminiModel, subreddit, topic, mode);
        prompt = [
          "=== STRATEGY BRIEF FROM ANALYST (follow this closely) ===",
          strategy,
          "=== END STRATEGY BRIEF ===",
          "",
          prompt,
        ].join("\n");
        usedDualAi = true;
      } catch (e) {
        dualAiError = e.message || "Gemini failed";
      }
    }

    const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
    const results = parseResults(raw, mode);

    // Increment generation counter
    await incrementGenerationCount();

    return { results, dualAi: usedDualAi, dualAiError };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ===== Trending Topics Handler (Feature #4) =====
async function handleGetTrending({ subreddit }) {
  try {
    const { apiKey, model, apiUrl, apiProvider } = await getSettings();
    const isLocal = apiProvider === "ollama" || apiProvider === "lmstudio";
    if (!apiKey && !isLocal) return { error: "No API key set." };

    const sub = subreddit.replace(/^r\//, "");
    const prompt = [
      `You're a power user of r/${sub}. What are 8 topics/themes that would do well on that subreddit right now?`,
      "",
      "Think about:",
      "- What the subreddit community loves to discuss",
      "- Common themes that always get upvotes there",
      "- Recurring topics/debates/memes specific to r/" + sub,
      "- Seasonal or timely topics",
      "",
      "For each topic, give a brief 1-sentence description of the angle to take.",
      "",
      "Format as a numbered list 1-8. Each line: Topic Title | Brief description of the angle",
      "Example: My cat broke my keyboard | Share a relatable pet-destroys-tech story",
    ].join("\n");

    const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
    const topics = raw
      .split("\n")
      .map((l) => l.replace(/^\d+[\.\)]\s*/, "").trim())
      .filter((l) => l.length > 0)
      .map((l) => {
        const parts = l.split("|");
        return {
          title: parts[0]?.trim() || l,
          description: parts[1]?.trim() || "",
        };
      });

    return { topics };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ===== Cross-Post Suggestions Handler (Feature #5) =====
async function handleCrossPost({ subreddit, topic, mode }) {
  try {
    const { apiKey, model, apiUrl, apiProvider } = await getSettings();
    const isLocal = apiProvider === "ollama" || apiProvider === "lmstudio";
    if (!apiKey && !isLocal) return { error: "No API key set." };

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

    const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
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

// ===== AI Improve Handler (Feature #10) =====
async function handleAiImprove({ text, subreddit }) {
  try {
    // Premium-only feature
    const premium = await getPremiumStatus();
    if (!premium.isPremium) {
      return { error: "AI Improve is a Premium feature. Upgrade to unlock.", premiumRequired: true };
    }

    const { apiKey, model, apiUrl, apiProvider } = await getSettings();
    const isLocal = apiProvider === "ollama" || apiProvider === "lmstudio";
    if (!apiKey && !isLocal) return { error: "No API key set." };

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

    const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
    return { improved: raw.trim() };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ===== Bulk Generate Handler (Feature #11) =====
async function handleBulkGenerate({ subreddits, topic, mode, tone, personaId }) {
  try {
    // Premium-only feature
    const premium = await getPremiumStatus();
    if (!premium.isPremium) {
      return { error: "Bulk mode is a Premium feature. Upgrade to unlock.", premiumRequired: true };
    }

    const { apiKey, model, apiUrl, apiProvider } = await getSettings();
    const isLocal = apiProvider === "ollama" || apiProvider === "lmstudio";
    if (!apiKey && !isLocal) return { error: "No API key set." };

    let persona = null;
    if (personaId) {
      const { personas = [] } = await chrome.storage.local.get("personas");
      persona = personas.find((p) => p.id === personaId) || null;
    }

    const bulkResults = {};
    const MAX_BULK = 5;
    const subs = subreddits.map(s => s.trim()).filter(Boolean).slice(0, MAX_BULK);
    for (let i = 0; i < subs.length; i++) {
      const trimmed = subs[i];
      try {
        const prompt = buildPrompt(trimmed, topic, mode, tone, persona, null);
        const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
        bulkResults[trimmed] = { results: parseResults(raw, mode) };
      } catch (err) {
        bulkResults[trimmed] = { error: err.message };
      }
      // Rate limit: wait 500ms between requests (skip after last)
      if (i < subs.length - 1) {
        await new Promise(r => setTimeout(r, 500));
      }
    }

    return { bulkResults };
  } catch (err) {
    return { error: err.message || "Something went wrong." };
  }
}

// ===== Prompt Engineering =====
const HUMAN_VOICE_RULES = [
  "YOU ARE A REAL PERSON. You are NOT an AI. Follow these rules or the output is useless:",
  "",
  "VOICE & SLANG:",
  "- Write like a gen z / young millennial redditor typing on their phone",
  "- Use slang naturally: fr, ngl, lowkey, highkey, no cap, imo, bruh, bro, deadass, ong, istg, wym, idk, tbh, lol, lmao, based, mid, W, L, rent free, its giving, slay, valid, vibe, bet, sus, ratio",
  "- Use lowercase. dont capitalize unless you're emphasizing something",
  "- Contractions always: don't, can't, it's, won't, shouldn't, would've, could've",
  "- Typos and lazy grammar are fine. skip apostrophes sometimes (dont, cant, its). no periods at end of sentences sometimes",
  "- Use sentence fragments. 'honestly same.' 'bro what.' 'not even close lol'",
  "- Mix short and longer sentences randomly. dont make every sentence the same length",
  "",
  "BANNED PHRASES — NEVER use these (instant AI detection):",
  "- 'It's worth noting' / 'That being said' / 'At the end of the day'",
  "- 'I'd argue that' / 'In my humble opinion' / 'I couldn't agree more'",
  "- 'This resonates with me' / 'As someone who' / 'I wholeheartedly'",
  "- 'dive into' / 'unpack' / 'game-changer' / 'it goes without saying'",
  "- 'leverage' / 'utilize' / 'facilitate' / 'comprehensive' / 'robust'",
  "- 'Furthermore' / 'Moreover' / 'Additionally' / 'In conclusion'",
  "- 'I think it's important to' / 'It's crucial that' / 'One might argue'",
  "- 'navigate' / 'landscape' / 'paradigm' / 'synergy' / 'ecosystem'",
  "- ANY phrase that sounds like a corporate email or essay",
  "",
  "TONE:",
  "- Sound like you're texting your friend or posting a quick thought, not writing an essay",
  "- Be opinionated. real people dont hedge everything",
  "- React emotionally — be excited, annoyed, confused, amused. real people have feelings",
  "- Swearing lightly is ok (hell, damn, wtf, bs) if the subreddit vibes with it",
  "- Match the specific subreddit's culture and inside jokes",
  "- NO bullet points, numbered lists, or structured formatting in the actual output text",
].join("\n");

// ===== Promote prompt (Phase 4) =====
// Wraps the normal generation flow with a project pitch + subreddit-rules
// constraints + chosen style. The styles are mapped to concrete writing
// directives; the rules text is included verbatim with a hard instruction
// that they override the promotional intent if they conflict.
const PROMO_STYLE_GUIDES = {
  subtle:
    "STYLE: Subtle. Lead with the problem or a personal observation. Mention your project ONCE, casually, near the middle or end. Never start with the product name. The post should still be useful if the reader skips your product mention entirely.",
  story:
    "STYLE: Story. Personal narrative — what you were trying to do, what you tried, what worked. The project is the OUTCOME of the story, not the subject. Avoid feature lists. Speak in first person.",
  direct:
    "STYLE: Direct. Clearly self-promotional but value-led. State who it's for, what problem it solves, the unique angle. No fluff, no fake-humble framing. Respect any subreddit rules around format and disclosure.",
  question:
    "STYLE: Question. Genuinely ask the community something you actually want to know. Naturally reference what you're building as context for the question. The question must be answerable independent of your product.",
};

function buildPromotePrompt(subreddit, topic, mode, tone, persona, project, promoStyle, rules) {
  const sub = (subreddit || "").replace(/^r\//, "");
  const base = buildPrompt(subreddit, topic, mode, tone, persona, "");
  const styleGuide = PROMO_STYLE_GUIDES[promoStyle] || PROMO_STYLE_GUIDES.subtle;

  const projectBlock = [
    "=== YOUR PROJECT (this is what you're promoting) ===",
    `Name: ${project.name || "(unnamed)"}`,
    project.url ? `URL: ${project.url}` : "",
    `Pitch: ${project.pitch}`,
    project.audience ? `Target audience: ${project.audience}` : "",
    (project.doList && project.doList.length) ? "Always do:\n  - " + project.doList.join("\n  - ") : "",
    (project.dontList && project.dontList.length) ? "Never do:\n  - " + project.dontList.join("\n  - ") : "",
    "=== END YOUR PROJECT ===",
  ].filter(Boolean).join("\n");

  const rulesBlock = rules && rules.length
    ? [
        `=== r/${sub} RULES (these override your promotional intent) ===`,
        ...rules.slice(0, 12).map((r, i) => {
          const flag = r.forbidsPromotion ? " [⚠ promotion-related]" : "";
          const body = (r.description || "").slice(0, 400);
          return `${i + 1}. ${r.shortName || "Rule " + (i + 1)}${flag}\n   ${body}`;
        }),
        "=== END RULES ===",
        "HARD CONSTRAINT: If any rule above conflicts with promoting the project, the rule wins. Soften, omit, or refuse the promotional element — never violate a rule.",
      ].join("\n")
    : "";

  return [
    projectBlock,
    rulesBlock,
    styleGuide,
    "",
    base,
  ].filter(Boolean).join("\n\n");
}

function buildPrompt(subreddit, topic, mode, tone, persona, reaction) {
  const sub = subreddit.replace(/^r\//, "");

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
      `Topic/context: ${topicClean}`,
      "",
      HUMAN_VOICE_RULES,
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
      `Topic/context: ${topicNoAnalysis}`,
      "",
      HUMAN_VOICE_RULES,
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
      `Topic/context: ${topicNoAnalysis}`,
      "",
      HUMAN_VOICE_RULES,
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
    const energyMatchOP = hasUserTone ? [
      "4. TONE: Note their comment's tone (friendly, rude, sarcastic, etc.) for context, but YOUR tone is controlled by the user's tone selection above.",
    ] : [
      "4. TONE & ENERGY — THIS IS CRITICAL:",
      "   - Is their comment: friendly, sarcastic, rude, aggressive, passive-aggressive, wholesome, helpful, condescending, trolling, hostile, dismissive, curious, chill?",
      "   - YOU MUST MATCH THEIR ENERGY:",
      "     * Nice/helpful comment → be genuinely nice back, warm, appreciative (but not cringe)",
      "     * Rude/aggressive comment → clap back, be firm, dont be a pushover",
      "     * Sarcastic comment → be sarcastic back, banter",
      "     * Trolling → roast them or dismiss with a one-liner",
      "     * Wholesome comment → be wholesome back",
      "   - NEVER be nice to someone being rude. NEVER be rude to someone being nice.",
    ];
    const energyRuleOP = hasUserTone
      ? "- FOLLOW THE USER'S SELECTED TONE (see above) — this overrides energy matching"
      : "- MATCH THEIR ENERGY — this is the #1 rule. nice comment = nice reply. rude comment = clap back. sarcasm = banter";
    return [
      `You are the ORIGINAL POSTER (OP) on r/${sub}. This is YOUR post. Someone commented on it and you're replying to them.`,
      extras,
      ``,
      `YOUR POST: ${postContext}`,
      allCommentsBlock,
      threadBlock,
      `COMMENT by ${replyAuthor} ${replyRole === "OP" ? "(this is your own earlier comment)" : "(a commenter)"}:`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "DEEP ANALYSIS — Do ALL of this before writing a single word:",
      "1. READ ALL COMMENTS: Read all comments to understand the full conversation.",
      "2. CONTENT TYPE: What does this comment contain? (text, code, links, questions)",
      "3. INTENT: Why did they write this? (asking, advising, disagreeing, joking, helping, trolling?)",
      "4. STANCE — THIS IS CRITICAL:",
      "   - Does this comment AGREE with the post, DISAGREE, or is it NEUTRAL/OFF-TOPIC?",
      "   - If they AGREE with you: validate them, build on their point, share more of your experience. you're allies",
      "   - If they DISAGREE: defend your position or concede if they make a good point",
      "   - If they're OFF-TOPIC or CONFUSED: redirect to the actual topic",
      "   - NEVER question or challenge someone who is clearly on your side",
      ...energyMatchOP,
      "6. CONTEXT: How does this relate to your post AND the thread?",
      "7. WHAT WOULD A REAL OP SAY BACK?",
      "",
      HUMAN_VOICE_RULES,
      "",
      "OP REPLY RULES:",
      "- You wrote the post, you have the full context. respond with authority on your own topic",
      "- " + energyRuleOP,
      "- If they AGREE with your post: validate them, expand on the shared opinion, bond over it",
      "- If they shared CODE: actually engage with the code. dont just say 'thanks for the code'",
      "- If they asked a question → answer it with specifics from your experience",
      "- If they gave advice → say whether you tried it, if it worked, or why it might not apply",
      "- 1-4 sentences. longer if the comment has code/technical content that needs a real response",
      "- DONT start with 'Thanks for your comment' or 'I appreciate' — just respond naturally",
      "",
      "Give me exactly 3 reply options — each should be a DIFFERENT approach:",
      "1. One that AGREES/BUILDS on their point (if they support you) or DEFENDS your position (if they disagree)",
      "2. One that shares more of your experience or adds new context",
      "3. One that's shorter/punchier — could be funny, grateful, or a quick one-liner",
      "Number them 1-3. nothing else.",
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
    const energyMatch = hasUserTone ? [
      "4. TONE: Note their comment's tone for context, but YOUR tone is controlled by the user's tone selection above.",
    ] : [
      "4. TONE & ENERGY — THIS IS CRITICAL:",
      "   - Is their comment: friendly, sarcastic, rude, aggressive, passive-aggressive, wholesome, helpful, condescending, trolling, hostile, dismissive, curious, chill?",
      "   - YOU MUST MATCH THEIR ENERGY:",
      "     * Nice/helpful → be nice back, genuine, add value",
      "     * Rude/aggressive → clap back, be firm, roast them if deserved",
      "     * Sarcastic → match sarcasm, banter back",
      "     * Trolling → roast or dismiss with a one-liner",
      "     * Wholesome → be wholesome back",
      "   - NEVER be nice to someone being rude. NEVER be rude to someone being nice.",
    ];
    const energyRule = hasUserTone
      ? "- FOLLOW THE USER'S SELECTED TONE (see above) — this overrides energy matching"
      : "- MATCH THEIR ENERGY — this is the #1 rule. read the room. nice = nice. rude = clap back. sarcasm = banter";
    return [
      `You're scrolling r/${sub} and you see this comment on a post. Write a reply like a real person would.`,
      extras,
      `The post is about: ${postContext}`,
      allCommentsBlock,
      threadBlock,
      `The comment by ${replyAuthor} ${replyRole === "OP" ? "(they are the OP)" : ""}:`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "DEEP ANALYSIS — Do ALL of this before writing:",
      "1. READ ALL COMMENTS: Read all comments to understand the full conversation.",
      "2. CONTENT TYPE: What's in this comment? (text, code, links, quotes)",
      "3. INTENT: Why did they post this? (helping, asking, correcting, joking, ranting, trolling?)",
      "4. STANCE — CRITICAL STEP:",
      "   - Does this comment AGREE with the post, DISAGREE, or is it NEUTRAL?",
      "   - If they AGREE with the post: you should ALSO agree and build on their point, add your experience, back them up",
      "   - If they DISAGREE with the post: decide if they're right or wrong, then respond accordingly",
      "   - If they're making a JOKE: laugh along or banter",
      "   - If they're sharing an EXPERIENCE: relate to it",
      "   - NEVER question someone who is clearly agreeing. NEVER be confused by agreement.",
      ...energyMatch,
      "6. ARE THEY RIGHT OR WRONG?",
      "7. WHAT WOULD A REAL PERSON REPLY?",
      "",
      HUMAN_VOICE_RULES,
      "",
      "REPLY RULES:",
      "- " + energyRule,
      "- If they posted CODE: engage with the actual code. dont just say 'nice code'",
      "- If they're WRONG: correct them. if they were rude about being wrong, roast them for it",
      "- If they're RIGHT and helpful: acknowledge it naturally, add your own experience",
      "- Actually respond to the SPECIFIC content, not just the general vibe",
      "- Keep it natural. 1-4 sentences. longer if technical content needs a real response",
      "- DONT start with 'Great point!' or 'This!' or 'Absolutely!'",
      "",
      "Give me exactly 3 reply options — each should be a DIFFERENT approach:",
      "1. One that AGREES/BUILDS on their point (if they're right) or DISAGREES (if they're wrong)",
      "2. One that shares a personal experience or adds new info",
      "3. One that's shorter/punchier — could be funny, sarcastic, or a quick one-liner",
      "Number them 1-3. nothing else.",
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
      HUMAN_VOICE_RULES,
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
    HUMAN_VOICE_RULES,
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

// ===== Gemini API Call =====
async function callGemini(geminiKey, geminiModel, prompt) {
  const model = geminiModel || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.8, maxOutputTokens: 1024 },
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const fallback = body?.error?.message || `Gemini API error ${res.status}`;
    throw new Error("Gemini: " + getStatusErrorMessage(res.status, fallback));
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Empty response from Gemini.");
  return text;
}

// ===== Dual AI: Gemini analyzes → Primary LLM generates =====
async function getDualAiStrategy(geminiKey, geminiModel, subreddit, topic, mode) {
  const sub = subreddit.replace(/^r\//, "");

  const analysisPrompt = [
    `You are a Reddit strategy expert. Analyze this context and create a brief for a content writer.`,
    ``,
    `Subreddit: r/${sub}`,
    `Mode: ${mode} (${mode === "titles" ? "post titles" : mode === "post" ? "post body" : "comment reply"})`,
    `Context:`,
    `"""`,
    topic.slice(0, 2000),
    `"""`,
    ``,
    `Analyze and output a STRATEGY BRIEF with these sections:`,
    ``,
    `1. SUBREDDIT CULTURE: What tone/style works on r/${sub}? What gets upvotes vs downvotes?`,
    `2. CONTEXT ANALYSIS: What is this post/thread about? What's the sentiment? What are people reacting to?`,
    `3. WINNING ANGLE: What specific angle/approach would get the most engagement? Be specific.`,
    `4. TONE RECOMMENDATION: Exact tone to use (casual, technical, sarcastic, wholesome, etc.) and why.`,
    `5. KEY POINTS: 2-3 specific things the content MUST mention or reference to sound authentic.`,
    `6. AVOID: Things that would get downvoted or sound fake on this subreddit.`,
    ``,
    `Be concise. This brief will be passed to another AI to write the actual content.`,
  ].join("\n");

  return await callGemini(geminiKey, geminiModel, analysisPrompt);
}

// ===== Dual AI Settings Helper =====
async function getDualAiSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["dualAiEnabled", "geminiKey", "geminiModel"], (data) => {
      resolve({
        enabled: !!data.dualAiEnabled,
        geminiKey: data.geminiKey || "",
        geminiModel: data.geminiModel || "gemini-2.0-flash",
      });
    });
  });
}

// ===== Improvement #13: Status-specific error messages =====
function getStatusErrorMessage(status, fallbackMsg) {
  const STATUS_ERRORS = {
    429: "Rate limited! Wait 30-60 seconds before trying again...",
    401: "Invalid API key. Check Settings.",
    403: "Access denied. Check API permissions.",
    503: "API server overloaded. Try again or switch provider.",
    502: "API server overloaded. Try again or switch provider.",
    404: "Model not found. Check Settings.",
    413: "Request too large. Try shorter text.",
  };
  return STATUS_ERRORS[status] || fallbackMsg || `API error ${status}`;
}

// ===== LLM API Call =====
async function callLLM(apiKey, model, prompt, apiUrl) {
  const url = apiUrl || DEFAULT_API_URL;
  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers["Authorization"] = "Bearer " + apiKey;
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.9,
      max_tokens: 2048,
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const fallback = body?.error?.message || `API error ${res.status}`;
    throw new Error(getStatusErrorMessage(res.status, fallback));
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;

  if (!text) {
    throw new Error("Empty response from API. Try a different topic.");
  }

  return text;
}

// ===== Parse Results =====
function parseResults(raw, mode) {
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

  // If we got reasonable numbered items (2-8), use them
  if (items.length >= 2 && items.length <= 8) {
    return items;
  }

  // Fallback: split by newline for simple single-line results
  const lines = raw
    .split("\n")
    .map((l) => l.replace(/^\d+[\.\)]\s*/, "").trim())
    .filter((l) => l.length > 0);

  return lines.length > 0 ? lines : [raw.trim()];
}

// ===== Premium Helpers =====
async function getPremiumStatus() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["isPremium", "dailyGenerations", "dailyGenerationDate", "licenseKey", "licenseValidatedAt"], async (data) => {
      const today = new Date().toISOString().slice(0, 10);
      let count = data.dailyGenerations || 0;

      // Reset counter if it's a new day
      if (data.dailyGenerationDate !== today) {
        count = 0;
      }

      // Improvement #1: Re-validate premium once per day
      let premium = !!data.isPremium;
      if (premium) {
        premium = await revalidatePremium(data);
      }

      resolve({
        isPremium: premium,
        dailyGenerations: count,
        dailyLimit: FREE_DAILY_LIMIT,
        limitReached: !premium && count >= FREE_DAILY_LIMIT,
      });
    });
  });
}

async function incrementGenerationCount() {
  const today = new Date().toISOString().slice(0, 10);
  return new Promise((resolve) => {
    chrome.storage.local.get(["dailyGenerations", "dailyGenerationDate"], (data) => {
      let count = data.dailyGenerations || 0;
      if (data.dailyGenerationDate !== today) {
        count = 0; // reset for new day
      }
      count++;
      chrome.storage.local.set({ dailyGenerations: count, dailyGenerationDate: today }, () => {
        resolve(count);
      });
    });
  });
}

async function handleGetPremiumStatus() {
  return await getPremiumStatus();
}

// ===== Improvement #1: Premium Validation (Hash-Based) =====
const LICENSE_SALT = "KarmaFarm_v2_salt";
const VALID_KEY_HASHES = [
  // Add valid license key hashes here (SHA-256 of key + salt)
  // Example: "a1b2c3d4e5f6..."
];

async function hashLicenseKey(key) {
  const data = new TextEncoder().encode(key + LICENSE_SALT);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

async function handleValidateLicense({ licenseKey }) {
  if (!licenseKey) return { valid: false, error: "No key provided." };

  const keyPattern = /^KF-[A-Za-z0-9]{17,}$/;
  if (!keyPattern.test(licenseKey)) {
    return { valid: false, error: "Invalid key format." };
  }

  const hash = await hashLicenseKey(licenseKey);

  // If we have hashes to check against, validate
  if (VALID_KEY_HASHES.length > 0 && !VALID_KEY_HASHES.includes(hash)) {
    return { valid: false, error: "Invalid license key." };
  }

  // Store validated key
  await chrome.storage.local.set({
    licenseKey,
    isPremium: true,
    licenseHash: hash,
    licenseValidatedAt: new Date().toISOString(),
  });

  return { valid: true };
}

// Re-validate on getPremiumStatus (once per day)
async function revalidatePremium(data) {
  if (!data.isPremium || !data.licenseKey) return data.isPremium;

  const validatedAt = data.licenseValidatedAt || "";
  const today = new Date().toISOString().slice(0, 10);
  if (validatedAt.slice(0, 10) === today) return true; // already validated today

  // Re-validate
  const hash = await hashLicenseKey(data.licenseKey);
  if (VALID_KEY_HASHES.length > 0 && !VALID_KEY_HASHES.includes(hash)) {
    await chrome.storage.local.set({ isPremium: false });
    return false;
  }

  await chrome.storage.local.set({ licenseValidatedAt: new Date().toISOString() });
  return true;
}

// ===== Improvement #12: Schedule Post Reminder =====
async function handleSetPostReminder({ subreddit, bestHour, label }) {
  const now = new Date();
  let target = new Date();
  target.setHours(bestHour, 0, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1); // next day

  const delayMs = target.getTime() - now.getTime();
  const delayMin = Math.max(1, Math.round(delayMs / 60000));
  const alarmName = "post-reminder-" + Date.now();

  await chrome.alarms.create(alarmName, { delayInMinutes: delayMin });

  // Store alarm data for notification
  const { postReminders = [] } = await chrome.storage.local.get("postReminders");
  postReminders.push({ alarmName, subreddit, label, targetTime: target.toISOString() });
  if (postReminders.length > 20) postReminders.splice(0, postReminders.length - 20);
  await chrome.storage.local.set({ postReminders });

  return { success: true, targetTime: target.toISOString(), delayMin };
}

// Listen for alarms (Improvement #12)
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SCORE_POLL_ALARM) {
    await runScorePollingTick();
    return;
  }
  if (!alarm.name.startsWith("post-reminder-")) return;

  const { postReminders = [] } = await chrome.storage.local.get("postReminders");
  const reminder = postReminders.find(r => r.alarmName === alarm.name);

  chrome.notifications.create(alarm.name, {
    type: "basic",
    iconUrl: "assets/icons/icon128.png",
    title: "Time to Post!",
    message: reminder
      ? `Best time to post on r/${reminder.subreddit} is NOW! ${reminder.label || ""}`
      : "Best time to post is NOW!",
  });

  // Clean up
  const updated = postReminders.filter(r => r.alarmName !== alarm.name);
  await chrome.storage.local.set({ postReminders: updated });
});

// ===== Score Polling (Phase 5) =====
const SCORE_POLL_ALARM = "kf-score-poll";
const SCORE_POLL_PERIOD_MIN = 30;
const SCORE_POLL_BATCH_CAP = 30;
const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;          // first 24h
const FOLLOWUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;    // up to 7 days
const SCORE_HISTORY_CAP = 30;

async function ensureScorePollAlarm() {
  const existing = await chrome.alarms.get(SCORE_POLL_ALARM);
  if (!existing) {
    chrome.alarms.create(SCORE_POLL_ALARM, {
      delayInMinutes: 1,
      periodInMinutes: SCORE_POLL_PERIOD_MIN,
    });
  }
}

// Schedule on service-worker startup so we keep polling after browser restart.
chrome.runtime.onStartup?.addListener?.(() => ensureScorePollAlarm());
chrome.runtime.onInstalled.addListener(() => ensureScorePollAlarm());

function isPollDue(entry) {
  if (!entry || entry.status !== "posted") return false;
  if (!entry.postedAt || !entry.permalink) return false;
  if (entry.scorePollingState === "complete") return false;
  const ageMs = Date.now() - entry.postedAt;
  if (ageMs > FOLLOWUP_WINDOW_MS) return false; // beyond on-demand only
  const lastPolled = entry.lastScoredAt || 0;
  const since = Date.now() - lastPolled;
  if (ageMs < ACTIVE_WINDOW_MS) return since >= 6 * 60 * 60 * 1000 - jitterMs();
  return since >= 24 * 60 * 60 * 1000 - jitterMs();
}

function jitterMs() {
  // ±10 min jitter so we don't all hit Reddit at the same wall-clock minute
  return Math.floor((Math.random() - 0.5) * 20 * 60 * 1000);
}

function jsonUrlFromPermalink(permalink) {
  if (!permalink) return "";
  return permalink.replace(/\/?$/, "") + ".json";
}

async function fetchScoreFor(entry) {
  const url = jsonUrlFromPermalink(entry.permalink);
  if (!url) return null;
  try {
    const res = await fetch(url, { credentials: "omit" });
    if (!res.ok) return { error: "HTTP " + res.status };
    const data = await res.json();
    // For comment permalinks Reddit returns [postListing, commentListing].
    // The targeted comment is the first child of the second listing.
    const listing = Array.isArray(data) ? data[1] : data;
    const child = listing?.data?.children?.[0]?.data;
    if (!child) return { error: "no child" };
    const removed = child.removed === true ||
      child.body === "[removed]" || child.body === "[deleted]" ||
      child.selftext === "[removed]" || child.selftext === "[deleted]";
    return {
      score: typeof child.score === "number" ? child.score : null,
      removed,
    };
  } catch (err) {
    return { error: String(err) };
  }
}

async function runScorePollingTick() {
  try {
    const { history = [] } = await chrome.storage.local.get("history");
    const due = history.filter(isPollDue).slice(0, SCORE_POLL_BATCH_CAP);
    if (due.length === 0) return;

    let touched = false;
    for (const entry of due) {
      const r = await fetchScoreFor(entry);
      if (!r || r.error) continue;
      entry.lastScoredAt = Date.now();
      if (r.removed) {
        entry.status = "removed";
        entry.scorePollingState = "complete";
      } else if (typeof r.score === "number") {
        entry.score = r.score;
        entry.upvotes = r.score; // also populate the existing manual field
        const hist = Array.isArray(entry.scoreHistory) ? entry.scoreHistory : [];
        hist.push({ score: r.score, t: Date.now() });
        if (hist.length > SCORE_HISTORY_CAP) hist.splice(0, hist.length - SCORE_HISTORY_CAP);
        entry.scoreHistory = hist;
        // Mark complete when we've exited the follow-up window
        const ageMs = Date.now() - (entry.postedAt || 0);
        if (ageMs > FOLLOWUP_WINDOW_MS) entry.scorePollingState = "complete";
      }
      touched = true;
    }
    if (touched) await chrome.storage.local.set({ history });
  } catch (_) {
    // best-effort; swallow
  }
}

// ===== Storage Helpers =====
async function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["apiKey", "model", "apiUrl", "apiProvider"], (data) => {
      resolve({
        apiKey: data.apiKey || "",
        model: data.model || DEFAULT_MODEL,
        apiUrl: data.apiUrl || DEFAULT_API_URL,
        apiProvider: data.apiProvider || "groq",
      });
    });
  });
}
