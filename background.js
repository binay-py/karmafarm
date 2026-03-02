// ===== LLM API Service Worker — v3.0 =====

const DEFAULT_MODEL = "llama-3.3-70b-versatile";
const DEFAULT_API_URL = "https://api.groq.com/openai/v1/chat/completions";

// ===== Tone Instructions Map (Feature #1) =====
const TONE_INSTRUCTIONS = {
  default: "",
  funny:
    "TONE OVERRIDE: Be funny, witty, and humorous. Use jokes, puns, and comedic timing. Think r/funny energy — make people actually laugh or exhale through their nose.",
  wholesome:
    "TONE OVERRIDE: Be warm, supportive, and wholesome. Positive energy, encouraging words. Think r/MadeMeSmile vibes — make people feel good.",
  controversial:
    "TONE OVERRIDE: Be provocative and controversial. Take a strong stance. Be bold and opinionated — the kind of take that gets 500 comments arguing. Dont be hateful, just spicy.",
  informative:
    "TONE OVERRIDE: Be informative and educational but still sound like a real person. Share facts/knowledge casually like you're explaining to a friend, not writing a textbook.",
  sarcastic:
    "TONE OVERRIDE: Be sarcastic and dry. Heavy sarcasm, deadpan delivery. Think the driest, most sarcastic person you know typing on reddit at 2am.",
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
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[msg.type];
  if (handler) {
    handler(msg).then(sendResponse);
    return true; // keep channel open for async response
  }
});

// ===== Generate Handler (extended with tone/persona/reaction/refinement) =====
async function handleGenerate({ subreddit, topic, mode, tone, personaId, reaction }) {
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

    // Load persona if selected
    let persona = null;
    if (personaId) {
      const { personas = [] } = await chrome.storage.local.get("personas");
      persona = personas.find((p) => p.id === personaId) || null;
    }

    let prompt = buildPrompt(subreddit, topic, mode, tone, persona, reaction);

    // Dual AI: Get strategy from Gemini first, inject into prompt
    const dualAi = await getDualAiSettings();
    let usedDualAi = false;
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
      } catch (_) {
        // Gemini failed — fall back to single AI silently
      }
    }

    const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);
    const results = parseResults(raw, mode);

    // Increment generation counter
    await incrementGenerationCount();

    return { results, dualAi: usedDualAi };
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

  // Detect reply target
  const replyMatch = topicNoThread.match(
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

  let reactionBlock = "";
  if (reaction) {
    reactionBlock = `\n\n[REACTION STYLE: ${reaction}]`;
  }

  let refineBlock = "";
  if (refinement) {
    refineBlock = `\n\nADDITIONAL INSTRUCTION FROM USER: ${refinement}`;
  }

  const extras = toneBlock + personaBlock + reactionBlock + refineBlock;

  if (mode === "titles") {
    return [
      `Pretend you're a real person who browses r/${sub} daily. You're coming up with post titles.`,
      `Topic/context: ${topicNoThread}`,
      "",
      HUMAN_VOICE_RULES,
      extras,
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
      `Topic/context: ${topicNoThread}`,
      "",
      HUMAN_VOICE_RULES,
      extras,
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
    const postContext = topicNoThread.replace(replyMatch[0], "").trim();
    const allCommentsBlock = allCommentsContext
      ? `\nALL COMMENTS ON THIS POST (read ALL of these to understand the full conversation before replying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    const threadBlock = threadContext
      ? `\nDIRECT THREAD CONTEXT (parent comments in the reply chain above the comment you're replying to):\n"""\n${threadContext}\n"""\n`
      : "";
    return [
      `You are the ORIGINAL POSTER (OP) on r/${sub}. This is YOUR post. Someone commented on it and you're replying to them.`,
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
      "1. READ ALL COMMENTS: You have been given ALL comments on this post. READ EVERY SINGLE ONE before replying.",
      "   - Understand the FULL conversation: who said what, who agreed, who disagreed, what jokes were made",
      "   - The comment you're replying to exists within this larger conversation — your reply should show you understand the context",
      "   - Pay attention to the thread context (direct parent comments) to understand the specific reply chain",
      "   - The comment you're replying to might be REFERENCING something from another comment. figure out what.",
      "2. CONTENT TYPE: What does this comment contain?",
      "   - Plain text opinion/story? Code snippet? Links/URLs? A question? A quote? A list of suggestions?",
      "   - If there's CODE: understand what the code does, what language it is, whether its correct or has bugs",
      "   - If there's LINKS: understand what they probably link to based on the URL/text",
      "   - If there's a QUOTE: understand what they're quoting and why",
      "3. INTENT: Why did they write this?",
      "   - Asking a question? Giving advice/solution? Sharing experience? Disagreeing? Joking? Criticizing? Helping? Trolling? Showing off?",
      "4. TONE & ENERGY — THIS IS CRITICAL:",
      "   - Is their comment: friendly, sarcastic, rude, aggressive, passive-aggressive, wholesome, helpful, condescending, trolling, hostile, dismissive, curious, chill?",
      "   - YOU MUST MATCH THEIR ENERGY:",
      "     * Nice/helpful comment → be genuinely nice back, warm, appreciative (but not cringe)",
      "     * Rude/aggressive comment → clap back, be firm, dont be a pushover. match their energy. if they're being a dick you can be a dick back",
      "     * Sarcastic comment → be sarcastic back, banter, dont take it seriously",
      "     * Passive-aggressive comment → call it out or be passive-aggressive back",
      "     * Trolling → either roast them or dismiss them with a one-liner",
      "     * Condescending comment → stand your ground, dont let them talk down to you",
      "     * Wholesome comment → be wholesome back",
      "     * Dismissive comment → either prove them wrong or brush them off",
      "   - NEVER be nice to someone being rude. NEVER be rude to someone being nice. READ THE ROOM.",
      "5. CONTEXT: How does this relate to your post AND the thread?",
      "   - Are they addressing the main point? A side detail? Responding to someone else's point?",
      "   - Are they right or wrong about what they're saying?",
      "6. WHAT WOULD A REAL OP SAY BACK?",
      "   - Based on all the above, what's the natural response that shows you actually understood everything?",
      "",
      HUMAN_VOICE_RULES,
      extras,
      "",
      "OP REPLY RULES:",
      "- You wrote the post, you have the full context. respond with authority on your own topic",
      "- MATCH THEIR ENERGY — this is the #1 rule. nice comment = nice reply. rude comment = clap back. sarcasm = banter. dont be a doormat to haters and dont be cold to supporters",
      "- If they shared CODE: actually engage with the code. point out if it works, suggest a fix, say you tried it, ask about a specific line. dont just say 'thanks for the code'",
      "- If they shared LINKS: acknowledge what the link is about. 'oh nice ill check that out' or 'yeah i saw that one but...'",
      "- If they asked a question → answer it with specifics from your experience, not generic answers",
      "- If they gave advice → say whether you tried it, if it worked, or why it might not apply",
      "- If they're being supportive → appreciate it casually, not 'thanks kind stranger' cringe",
      "- If they're being rude/hostile → defend yourself, push back, dont apologize. 'bro what are you even talking about' or 'lol imagine being this pressed' or call out their bs directly",
      "- If they disagree → defend your point with reasoning or acknowledge theirs if they're right. dont be fake nice about it",
      "- If they're joking → banter back",
      "- If they're wrong → correct them naturally, not condescendingly",
      "- If they're trolling → roast them or give a dismissive one-liner. dont feed the troll with a serious response",
      "- 1-4 sentences. longer if the comment has code/technical content that needs a real response",
      "- DONT start with 'Thanks for your comment' or 'I appreciate' — just respond naturally",
      "",
      "Give me exactly 3 reply options, numbered 1-3. nothing else.",
    ].join("\n");
  }

  if (isReply) {
    const postContext = topicNoThread.replace(replyMatch[0], "").trim();
    const allCommentsBlock = allCommentsContext
      ? `\nALL COMMENTS ON THIS POST (read ALL of these to understand the full conversation and what everyone is saying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    const threadBlock = threadContext
      ? `\nDIRECT THREAD CONTEXT (parent comments in the reply chain above the comment you're replying to):\n"""\n${threadContext}\n"""\n`
      : "";
    return [
      `You're scrolling r/${sub} and you see this comment on a post. Write a reply like a real person would.`,
      `The post is about: ${postContext}`,
      allCommentsBlock,
      threadBlock,
      `The comment by ${replyAuthor} ${replyRole === "OP" ? "(they are the OP)" : ""}:`,
      `"""`,
      replyTarget,
      `"""`,
      "",
      "DEEP ANALYSIS — Do ALL of this before writing:",
      "1. READ ALL COMMENTS: You have been given ALL comments on this post. READ EVERY SINGLE ONE.",
      "   - Understand the FULL conversation: who posted what, especially any code/links/examples",
      "   - This comment exists in a larger discussion — your reply should show awareness of what others have said",
      "   - Pay attention to the direct thread context (parent comments in the reply chain) for the specific chain you're in",
      "   - This comment might be REPLYING to something from another comment, not just the post itself",
      "   - Example: if someone posted code with a bug, and this person is explaining the bug — you need to understand both the code AND the explanation",
      "2. CONTENT TYPE: What's actually in this comment?",
      "   - Plain text? Code? Links? Images? A quote from somewhere? A list?",
      "   - If CODE: what language? what does it do? is it correct? any bugs or improvements?",
      "   - If LINKS: what are they linking to? is it relevant? is it helpful?",
      "   - If QUOTE: what are they quoting and what point are they making with it?",
      "3. INTENT: Why did they post this?",
      "   - Helping? Showing off? Asking? Correcting someone? Joking? Ranting? Sharing experience? Being a dick? Trolling?",
      "4. TONE & ENERGY — THIS IS CRITICAL:",
      "   - Is their comment: friendly, sarcastic, rude, aggressive, passive-aggressive, wholesome, helpful, condescending, trolling, hostile, dismissive, curious, chill?",
      "   - YOU MUST MATCH THEIR ENERGY:",
      "     * Nice/helpful → be nice back, genuine, add value",
      "     * Rude/aggressive → clap back, be firm, roast them if deserved. dont be a pushover",
      "     * Sarcastic → match sarcasm, banter back",
      "     * Passive-aggressive → call it out or match it",
      "     * Trolling → roast or dismiss with a one-liner",
      "     * Condescending → stand your ground, correct them confidently",
      "     * Wholesome → be wholesome back",
      "   - NEVER be nice to someone being rude. NEVER be rude to someone being nice. READ THE ROOM.",
      "5. ARE THEY RIGHT OR WRONG?",
      "   - If they shared code/advice/info — is it actually correct? outdated? missing something?",
      "   - Do they correctly understand the thread context, or did they miss something?",
      "6. WHAT WOULD A REAL PERSON REPLY?",
      "   - Based on everything above (thread + comment + post + THEIR TONE), what's the genuine reaction?",
      "",
      HUMAN_VOICE_RULES,
      extras,
      "",
      "REPLY RULES:",
      "- MATCH THEIR ENERGY — this is the #1 rule. read the room. nice = nice. rude = clap back. sarcasm = banter. wholesome = warm. hostile = stand your ground",
      "- If they posted CODE: engage with the actual code. 'wait doesnt this break if X?' or 'oh clean, i wouldve done Y tho' or 'this is basically what i needed lol'. DONT just say 'nice code'",
      "- If they posted LINKS: react to what the link is. 'lol that article is wild' or 'bookmarked this, ty'",
      "- If they're WRONG about something: correct them. if they were rude about being wrong, roast them for it",
      "- If they're RIGHT and helpful: acknowledge it naturally, add your own experience",
      "- If they're being a DICK: dont take it. push back. 'bro what lol' or 'tell me you didnt read the post without telling me' or just roast them",
      "- If they're TROLLING: dismiss or roast. 'least unhinged r/${sub} user' or just a dry one-liner",
      "- Actually respond to the SPECIFIC content, not just the general vibe",
      "- Keep it natural. 1-4 sentences. longer if technical content needs a real response",
      "- DONT start with 'Great point!' or 'This!' or 'Absolutely!'",
      "- One option can match their energy exactly, one can be more chill, one can escalate or add your own angle",
      "",
      "Give me exactly 3 reply options, numbered 1-3. nothing else.",
    ].join("\n");
  }

  if (isUserOP) {
    const opPostContext = topicNoThread;
    const opAllCommentsBlock = allCommentsContext
      ? `\nOTHER COMMENTS ON YOUR POST (read these to know what people are saying):\n"""\n${allCommentsContext}\n"""\n`
      : "";
    return [
      `You are the ORIGINAL POSTER (OP) on r/${sub}. This is YOUR post. You want to drop a comment on your own post.`,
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
      "- What are people probably saying in the comments? what would the general reaction be?",
      "- What useful thing can you add as the OP that you didnt say in the original post?",
      "",
      HUMAN_VOICE_RULES,
      extras,
      "",
      "OP COMMENT RULES:",
      "- Add something NEW — extra context, a follow-up, a clarification, an update, a reaction to the thread",
      "- If your post has CODE: maybe add a note about an edge case, why you chose that approach, or a fix you found",
      "- If your post asks a QUESTION: maybe add more details about what you tried",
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
  return [
    `You're a real person browsing r/${sub} and you see this post. Drop a comment like you normally would.`,
    ``,
    `POST:`,
    `"""`,
    topicNoThread,
    `"""`,
    generalCommentsBlock,
    "",
    "ANALYZE THE POST FIRST:",
    "- What kind of post is this? (question, rant, tutorial, meme, code, showcase, discussion, help request, rage bait, hot take, flex?)",
    "- Does it contain code? If yes — what language, what does it do, is it correct?",
    "- Does it contain links? What are they about?",
    "- Is the person right or wrong about what they're saying?",
    "- What's the TONE/ENERGY of the post? (wholesome, angry, funny, sad, bragging, frustrated, chill, toxic, humble, sarcastic?)",
    "- MATCH THE ENERGY: if the post is wholesome → be warm. if its a rant → empathize or push back. if its funny → be funny back. if its a bad take → call it out. if they're flexing → roast or hype. READ THE ROOM.",
    "- What would a real person with relevant experience actually comment?",
    "",
    HUMAN_VOICE_RULES,
    extras,
    "",
    "COMMENT RULES:",
    "- React to the SPECIFIC content, not just the general vibe",
    "- If there's CODE: engage with the code. suggest an improvement, point out a bug, say what you'd do differently. dont just say 'nice code bro'",
    "- If there's a QUESTION: actually answer it with real info, or share your experience with the same problem",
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
