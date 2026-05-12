document.addEventListener("DOMContentLoaded", () => {
  // ===== DOM refs =====
  const tabBtns = document.querySelectorAll(".tab-btn");
  const tabContents = document.querySelectorAll(".tab-content");
  const modeBtns = document.querySelectorAll(".mode-btn");
  const generateBtn = document.getElementById("generate-btn");
  const subredditInput = document.getElementById("subreddit");
  const topicInput = document.getElementById("topic");
  const loadingEl = document.getElementById("loading");
  const resultsEl = document.getElementById("results");
  const resultsList = document.getElementById("results-list");
  const errorEl = document.getElementById("error");
  const darkToggle = document.getElementById("dark-mode-toggle");
  const iconSun = darkToggle?.querySelector(".icon-sun");
  const iconMoon = darkToggle?.querySelector(".icon-moon");
  const templatesEmpty = document.getElementById("templates-empty");
  const templatesList = document.getElementById("templates-list");
  const toastEl = document.getElementById("toast");

  const readPageBtn = document.getElementById("read-page-btn");
  const readPageStatus = document.getElementById("read-page-status");
  const commentPicker = document.getElementById("comment-picker");
  const commentListEl = document.getElementById("comment-list");
  const commentClearBtn = document.getElementById("comment-clear-btn");
  const commentCountEl = document.getElementById("comment-count");
  const commentShowMore = document.getElementById("comment-show-more");
  // Auto-detected OP status (no manual toggle)
  let isUserOP = false;

  const toneSelect = document.getElementById("tone-select");
  const personaSelect = document.getElementById("persona-select");
  const bulkToggle = document.getElementById("bulk-toggle");
  const bulkHint = document.getElementById("bulk-hint");
  const quickReactions = document.getElementById("quick-reactions");
  const reactionBtns = document.querySelectorAll(".reaction-btn");
  const rulesWarning = document.getElementById("subreddit-rules-warning");
  const rulesText = document.getElementById("subreddit-rules-text");
  const regenRow = document.getElementById("regen-row");
  const regenBtn = document.getElementById("regen-btn");
  const refineInput = document.getElementById("refine-input");
  const refineBtn = document.getElementById("refine-btn");
  const crossPostBtn = document.getElementById("cross-post-btn");
  const crossPostResults = document.getElementById("cross-post-results");
  const advancedToggle = document.getElementById("advanced-toggle");
  const advancedOptions = document.getElementById("advanced-options");

  // Premium DOM refs
  const proBadge = document.getElementById("pro-badge");
  const genCounter = document.getElementById("gen-counter");
  const genCounterText = document.getElementById("gen-counter-text");
  const personaLock = document.getElementById("persona-lock");
  const bulkLock = document.getElementById("bulk-lock");
  const upgradeModal = document.getElementById("upgrade-modal");
  const upgradeModalSettings = document.getElementById("upgrade-modal-settings");
  const upgradeModalClose = document.getElementById("upgrade-modal-close");

  // Premium state
  let isPremium = false;
  let dailyGenerations = 0;
  const FREE_DAILY_LIMIT = 15;

  // ===== Improvement #2: Onboarding / First-Run =====
  (async () => {
    const data = await chrome.storage.local.get(["apiKey", "onboardingDone"]);
    if (!data.apiKey && !data.onboardingDone) {
      const overlay = document.getElementById("onboarding-overlay");
      overlay.style.display = "flex";

      document.getElementById("onboarding-key-toggle").addEventListener("click", () => {
        const keyInput = document.getElementById("onboarding-key");
        const isHidden = keyInput.type === "password";
        keyInput.type = isHidden ? "text" : "password";
      });

      document.getElementById("onboarding-save").addEventListener("click", async () => {
        const key = document.getElementById("onboarding-key").value.trim();
        if (!key) { showToast("Please paste your API key."); return; }
        await chrome.storage.local.set({
          apiKey: key,
          apiProvider: "groq",
          apiUrl: "https://api.groq.com/openai/v1/chat/completions",
          model: "llama-3.3-70b-versatile",
          onboardingDone: true,
        });
        overlay.style.display = "none";
        showToast("API key saved! You're ready to go.");
      });

      document.getElementById("onboarding-skip").addEventListener("click", async () => {
        await chrome.storage.local.set({ onboardingDone: true });
        overlay.style.display = "none";
      });
    }
  })();

  // ===== Improvement #6: Quick Settings in Popup =====
  const settingsBtn = document.getElementById("settings-btn");
  if (settingsBtn) settingsBtn.addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  // Advanced options toggle
  advancedToggle?.addEventListener("click", () => {
    const open = advancedOptions.style.display !== "none";
    advancedOptions.style.display = open ? "none" : "block";
    advancedToggle.classList.toggle("open", !open);
  });

  // ===== Premium: Load status on startup =====
  async function loadPremiumStatus() {
    try {
      const status = await chrome.runtime.sendMessage({ type: "getPremiumStatus" });
      if (!status) return; // service worker not ready
      isPremium = !!status.isPremium;
      dailyGenerations = status.dailyGenerations || 0;

      // Show/hide PRO badge
      if (proBadge) proBadge.style.display = isPremium ? "inline" : "none";

      // Show/hide lock badges
      if (personaLock) personaLock.style.display = isPremium ? "none" : "inline";
      if (bulkLock) bulkLock.style.display = isPremium ? "none" : "inline";
      const flavorPromoteLock = document.getElementById("flavor-promote-lock");
      if (flavorPromoteLock) flavorPromoteLock.style.display = isPremium ? "none" : "inline";

      // Update generation counter
      updateGenCounter();
    } catch (_) {
      // Service worker may not be ready yet — retry once after delay
      setTimeout(loadPremiumStatus, 1000);
    }
  }

  function updateGenCounter() {
    if (isPremium) {
      genCounter.style.display = "none";
      return;
    }
    genCounter.style.display = "block";
    genCounterText.textContent = `${dailyGenerations}/${FREE_DAILY_LIMIT} generations today`;
    genCounter.className = "gen-counter";
    if (dailyGenerations >= FREE_DAILY_LIMIT) {
      genCounter.classList.add("limit");
    } else if (dailyGenerations >= FREE_DAILY_LIMIT - 3) {
      genCounter.classList.add("warning");
    }
  }

  function showUpgradeModal() {
    upgradeModal.style.display = "flex";
  }

  if (upgradeModalClose) upgradeModalClose.addEventListener("click", () => {
    upgradeModal.style.display = "none";
  });

  if (upgradeModalSettings) upgradeModalSettings.addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
    upgradeModal.style.display = "none";
  });

  if (upgradeModal) upgradeModal.addEventListener("click", (e) => {
    if (e.target === upgradeModal) upgradeModal.style.display = "none";
  });

  loadPremiumStatus();

  const INITIAL_VISIBLE = 4;
  let currentMode = "titles";
  let isFullPostMode = false;
  let lastPageData = null;
  let selectedCommentIdx = "";
  let commentsExpanded = false;
  let lastGenParams = null;
  let selectedReaction = null;

  // ===== Feature #14 + Improvement #5: Subreddit Rules Checker (expanded) =====
  const SUBREDDIT_RULES = {
    askreddit: "Questions only as titles. No personal opinions in title. No yes/no questions. Must be open-ended.",
    todayilearned: "Title must start with 'TIL'. Must link to a source. No personal experiences. No politics < 2 months old.",
    showerthoughts: "No puns/wordplay. Must be original thought. No 'obvious' observations. No questions.",
    explainlikeimfive: "Title must start with 'ELI5:'. Must be a conceptual question. No straightforward factual questions.",
    unpopularopinion: "Must be an actual unpopular opinion. No politics. No mega-thread topics. Must elaborate in body.",
    tifu: "Title must start with 'TIFU by'. Must be your own story. Weekends only for non-sexual NSFW.",
    amitheasshole: "Title must start with 'AITA for'. Must describe interpersonal conflict. No violence.",
    relationship_advice: "Include ages and genders in title. Must be asking for advice. No general rants.",
    pics: "No screenshots. No pictures of text. Must link directly to image. Descriptive titles only.",
    funny: "No memes (use r/memes). No SMS screenshots. Must attempt humor. Tag NSFW appropriately.",
    gaming: "No generic memes (use r/gamingmemes). Tag spoilers. Credit fan art creators.",
    technology: "No self-promotion. No images/videos. Must be tech news or discussion.",
    science: "Must link peer-reviewed research. No editorialized titles. No pseudoscience.",
    worldnews: "No US internal news. No editorials/opinion pieces. English sources only.",
    news: "Title must match article headline. No opinion pieces. No paywalled content.",
    memes: "Must be a meme. No reaction images without captions. Tag NSFW. No meta-Reddit memes.",
    aww: "No sad content. No captive/exotic animals. No asking for upvotes. Descriptive titles only.",
    interestingasfuck: "Must be genuinely interesting. No screenshots. Source required if claim. No clickbait titles.",
    mildlyinteresting: "OC only. Title must describe the content. No memes, no screenshots, no overlaid text.",
    nosleep: "Must be written as a true story (even if fiction). No 'debunking'. Stay in character in comments.",
    writingprompts: "Title must start with [WP]. No prompts that are full stories. Responses must be > 100 words.",
    personalfinance: "No referral links. Include relevant financial details. No polls or surveys.",
    legaladvice: "Include your location. No recommending specific lawyers. No illegal advice. Flair your post.",
    relationships: "Include ages/genders/relationship length in title. Must be asking for advice. No general venting.",
    diy: "Must show the process, not just the final result. Minimum 3 progress photos. Include details in comments.",
    fitness: "No medical advice. Use daily thread for simple questions. Progress posts on designated days only.",
    food: "Include [Homemade] or [I ate] tag. No recipes in title. Recipe must be in comments.",
    programming: "No memes (use r/ProgrammerHumor). Must be about programming, not tech news.",
    webdev: "No 'rate my portfolio' outside feedback thread. No job postings. Flair your post.",
    cscareerquestions: "Use daily chat thread for quick questions. Include relevant details (YOE, location, etc.).",
    changemyview: "Title must start with 'CMV:'. Must be willing to change view. Must respond to comments.",
    outoftheloop: "Title must start with 'Why' or 'What's'. Must be a genuine question about current events.",
    nottheonion: "Title must be the exact article headline. Article must be from legitimate news source.",
    advice: "Include age and context. Must be a real situation seeking genuine advice.",
    dataisbeautiful: "Must include [OC] tag for original content. Source and tool must be cited in comments.",
    lifeprotips: "Title must start with 'LPT:'. Must be an actionable tip. No common sense tips.",
    movies: "Tag spoilers. No piracy links. Discussion posts must have substance beyond 'I liked it'.",
    music: "Follow title format: Artist -- Title [genre] (year). No Spotify/YouTube playlists.",
    books: "No piracy links. Spoilers must be tagged. Recommendation requests go in weekly thread.",
  };

  // ===== Feature #3: Best Time to Post (EST data) =====
  // Peak times in EST (UTC-5). Based on Reddit traffic analysis — most US-heavy subs peak 6-10AM EST.
  // Source patterns: posts in /new at these times get most upvotes over 24h.
  // Times auto-convert to user's local timezone.
  const PEAK_TIMES = {
    // Major defaults (researched via Reddit post analysis tools)
    askreddit: { best: [6, 8], worst: [22, 1], note: "Post before US wakes up — catches the rising queue" },
    funny: { best: [6, 8], worst: [1, 4], note: "US morning scroll gets you into Hot by afternoon" },
    pics: { best: [6, 8], worst: [1, 3], note: "Visual content catches US morning browsers" },
    todayilearned: { best: [5, 7], worst: [23, 2], note: "Very early EST — less competition in /new" },
    gaming: { best: [7, 9], worst: [2, 5], note: "Before US gamers start their day" },
    worldnews: { best: [5, 7], worst: [22, 1], note: "Catches EU afternoon + US morning overlap" },
    news: { best: [6, 8], worst: [0, 3], note: "Aligns with US morning news cycle" },
    science: { best: [5, 7], worst: [22, 1], note: "Early EST for global academic audience" },
    technology: { best: [7, 9], worst: [1, 4], note: "US tech workers start browsing" },
    memes: { best: [7, 9], worst: [2, 5], note: "Catch the morning procrastination wave" },
    aww: { best: [6, 8], worst: [0, 3], note: "Morning feel-good content does best" },
    showerthoughts: { best: [5, 7], worst: [23, 2], note: "Less /new competition early EST" },
    movies: { best: [8, 10], worst: [2, 5], note: "Discussion picks up mid-morning US" },
    music: { best: [7, 9], worst: [2, 5], note: "US morning commute listening crowd" },
    books: { best: [6, 8], worst: [1, 4], note: "Morning readers checking in" },
    dataisbeautiful: { best: [7, 9], worst: [0, 3], note: "US work hours — data crowd online" },
    explainlikeimfive: { best: [5, 7], worst: [22, 1], note: "Early EST for less /new competition" },
    lifeprotips: { best: [6, 8], worst: [23, 2], note: "Morning self-improvement browsing" },
    unpopularopinion: { best: [7, 9], worst: [2, 5], note: "Debate energy peaks US mid-morning" },
    programming: { best: [7, 9], worst: [2, 5], note: "US devs browse before/during work" },
    // Tech & dev
    webdev: { best: [7, 9], worst: [2, 5], note: "US developer work hours" },
    learnprogramming: { best: [6, 8], worst: [1, 4], note: "Catches US students + working learners" },
    javascript: { best: [7, 9], worst: [2, 5], note: "US/EU developer overlap hours" },
    python: { best: [7, 9], worst: [1, 4], note: "Global dev audience, US morning peak" },
    reactjs: { best: [7, 9], worst: [2, 5], note: "Frontend devs during US work hours" },
    node: { best: [7, 9], worst: [2, 5], note: "Backend devs US work hours" },
    cscareerquestions: { best: [6, 8], worst: [0, 3], note: "Career posts before US work day" },
    experienceddevs: { best: [7, 9], worst: [2, 5], note: "Senior devs during US work hours" },
    machinelearning: { best: [7, 9], worst: [1, 4], note: "Researchers US/EU overlap" },
    artificial: { best: [7, 9], worst: [1, 4], note: "AI community US morning" },
    linux: { best: [7, 9], worst: [1, 4], note: "Global tech crowd, US peak" },
    android: { best: [7, 9], worst: [2, 5], note: "Mobile dev US work hours" },
    apple: { best: [7, 9], worst: [2, 5], note: "Apple community US hours" },
    iphone: { best: [7, 9], worst: [2, 5], note: "Consumer tech US daytime" },
    buildapc: { best: [8, 10], worst: [2, 5], note: "PC enthusiasts US mid-morning" },
    pcmasterrace: { best: [8, 10], worst: [2, 5], note: "PC gamers US morning/lunch" },
    // Finance & crypto
    wallstreetbets: { best: [6, 8], worst: [22, 1], note: "Pre-market hours — max hype" },
    cryptocurrency: { best: [6, 8], worst: [2, 5], note: "24/7 market but US morning dominates" },
    bitcoin: { best: [6, 8], worst: [2, 5], note: "US morning market discussion" },
    personalfinance: { best: [6, 8], worst: [23, 2], note: "US morning financial planning" },
    stocks: { best: [6, 8], worst: [22, 1], note: "Pre-market and market open hours" },
    investing: { best: [6, 8], worst: [23, 2], note: "US morning market hours" },
    // Lifestyle & entertainment
    fitness: { best: [5, 7], worst: [22, 1], note: "Early risers and gym crowd" },
    loseit: { best: [5, 7], worst: [22, 1], note: "Morning motivation crowd" },
    food: { best: [8, 10], worst: [2, 5], note: "US mid-morning food browsing" },
    cooking: { best: [8, 10], worst: [2, 5], note: "Meal planning US daytime" },
    relationships: { best: [6, 8], worst: [0, 3], note: "US morning emotional posts" },
    relationship_advice: { best: [6, 8], worst: [0, 3], note: "US morning advice seeking" },
    amitheasshole: { best: [6, 8], worst: [0, 3], note: "Catches US morning drama readers" },
    tifu: { best: [6, 8], worst: [1, 4], note: "US morning story consumption" },
    nosleep: { best: [18, 20], worst: [6, 9], note: "Horror peaks US evening/night" },
    writingprompts: { best: [7, 9], worst: [2, 5], note: "US creative writing hours" },
    changemyview: { best: [7, 9], worst: [1, 4], note: "US debate hours" },
    outoftheloop: { best: [7, 9], worst: [1, 4], note: "US catching-up hours" },
    diy: { best: [7, 9], worst: [1, 4], note: "Weekend warriors browse US morning" },
    // Sports
    nba: { best: [9, 11], worst: [3, 6], note: "Post-game discussion US timezone" },
    nfl: { best: [9, 11], worst: [3, 6], note: "US sports discussion hours" },
    soccer: { best: [5, 7], worst: [22, 1], note: "EU match times + US morning" },
    formula1: { best: [5, 7], worst: [22, 1], note: "EU race times overlap" },
    // India & South Asia (audience is mostly IST — peak is IST evening 7-10PM = EST 8:30AM-11:30AM)
    india: { best: [8, 11], worst: [16, 19], note: "IST evening (7-10PM) — most active hours" },
    indiasocial: { best: [8, 11], worst: [16, 19], note: "IST evening peak engagement" },
    bollywood: { best: [8, 11], worst: [16, 19], note: "IST evening entertainment browsing" },
    indiangaming: { best: [9, 12], worst: [16, 19], note: "IST late evening gaming hours" },
    developersindia: { best: [8, 11], worst: [16, 19], note: "IST evening after work hours" },
    bangalore: { best: [8, 11], worst: [16, 19], note: "IST evening — IT crowd off work" },
    mumbai: { best: [8, 11], worst: [16, 19], note: "IST evening local engagement" },
    delhi: { best: [8, 11], worst: [16, 19], note: "IST evening local engagement" },
    jeeneetards: { best: [11, 14], worst: [0, 4], note: "IST 9PM-midnight — students post after study" },
    indianteenagers: { best: [11, 14], worst: [0, 4], note: "IST 9PM-midnight — after school/tuition" },
    nepal: { best: [8, 11], worst: [16, 19], note: "NPT evening overlap with IST crowd" },
    collegeadmissions: { best: [6, 8], worst: [1, 4], note: "US morning student anxiety hours" },
  };

  // ===== Feature #6: AI Detection Score =====
  const AI_BANNED_PHRASES = [
    "it's worth noting", "that being said", "at the end of the day",
    "i'd argue that", "in my humble opinion", "i couldn't agree more",
    "this resonates with me", "as someone who", "i wholeheartedly",
    "dive into", "unpack", "game-changer", "it goes without saying",
    "leverage", "utilize", "facilitate", "comprehensive", "robust",
    "furthermore", "moreover", "additionally", "in conclusion",
    "i think it's important to", "it's crucial that", "one might argue",
    "navigate", "landscape", "paradigm", "synergy", "ecosystem",
    "delve", "tapestry", "multifaceted", "nuanced", "pivotal",
  ];

  function computeHumanScore(text) {
    let score = 100;
    const lower = text.toLowerCase();

    // Check banned AI phrases (-8 each)
    for (const phrase of AI_BANNED_PHRASES) {
      if (lower.includes(phrase)) score -= 8;
    }

    // Sentence length variation (good = varied)
    const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 0);
    if (sentences.length > 1) {
      const lengths = sentences.map(s => s.trim().split(/\s+/).length);
      const avg = lengths.reduce((a, b) => a + b, 0) / lengths.length;
      const variance = lengths.reduce((sum, l) => sum + Math.pow(l - avg, 2), 0) / lengths.length;
      if (variance < 4) score -= 10; // too uniform
    }

    // Slang usage (bonus)
    const slangWords = ["fr", "ngl", "lowkey", "imo", "bruh", "bro", "tbh", "lol", "lmao", "based", "mid", "sus", "bet", "vibe", "idk", "istg", "ong", "deadass"];
    let slangCount = 0;
    for (const s of slangWords) {
      if (new RegExp("\\b" + s + "\\b", "i").test(lower)) slangCount++;
    }
    if (slangCount > 0) score += Math.min(slangCount * 3, 10);

    // Capitalization patterns — all properly capitalized sentences = -5
    const startsCapital = sentences.filter(s => /^[A-Z]/.test(s.trim())).length;
    if (sentences.length > 2 && startsCapital === sentences.length) score -= 5;

    // List formatting = -15
    if (/^\s*[-*•]\s/m.test(text) || /^\s*\d+\.\s/m.test(text)) score -= 15;

    // Too many commas (overly structured) = -5
    const commaRatio = (text.match(/,/g) || []).length / Math.max(text.split(/\s+/).length, 1);
    if (commaRatio > 0.15) score -= 5;

    // Very long text with no contractions = -8
    if (text.length > 200) {
      const contractions = ["don't", "can't", "it's", "won't", "shouldn't", "wouldn't", "couldn't", "i'm", "you're", "they're", "we're", "isn't", "aren't", "wasn't", "weren't", "didn't", "doesn't", "dont", "cant", "its", "wont", "im", "youre"];
      let hasContraction = false;
      for (const c of contractions) {
        if (lower.includes(c)) { hasContraction = true; break; }
      }
      if (!hasContraction) score -= 8;
    }

    return Math.max(0, Math.min(100, score));
  }

  // ===== Sentiment Detection =====
  // ===== Word-boundary matcher (avoids "cope" matching "scope", etc.) =====
  function countMatches(text, phrases) {
    let score = 0;
    for (const p of phrases) {
      // Use word boundary regex for single words, includes() for multi-word phrases
      if (p.includes(" ")) {
        if (text.includes(p)) score++;
      } else {
        if (new RegExp("\\b" + p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(text)) score++;
      }
    }
    return score;
  }

  function detectSentiment(text) {
    const lower = text.toLowerCase();
    const wordCount = text.split(/\s+/).length;

    // --- Hostile: only clear insults/attacks, NOT common words used in stories ---
    const hostile = [
      "stfu", "shut up", "idiot", "stupid", "dumb", "moron", "trash", "garbage",
      "clown", "loser", "pathetic", "cringe", "nobody asked",
      "brain dead", "braindead", "delusional", "touch grass", "get a life",
      "you're wrong", "youre wrong", "terrible take", "worst take", "bad take",
      "shit take", "gtfo", "kys", "go away", "piss off", "fuck off",
      "are you serious", "are you kidding", "absolute garbage",
      "waste of time", "joke of a", "what a joke",
    ];

    // --- Sarcastic: rhetorical/mocking phrases ---
    const sarcastic = [
      "wow really", "oh wow", "oh really", "you dont say",
      "you don't say", "what a surprise", "gee thanks",
      "thanks captain obvious", "sure buddy",
      "sure thing", "yeah right", "lmao sure", "cope harder", "/s",
      "how is this even", "how is that even", "imagine thinking",
      "imagine being", "tell me you", "most sane",
      "least unhinged", "big brain", "genius move", "totally not",
      "who would have thought", "color me surprised", "slow clap",
      "oh no anyway", "lol ok", "ok buddy",
      "bro really", "bruh moment",
    ];

    // --- Friendly: positive, supportive, appreciative ---
    const friendly = [
      "thank you", "thanks", "appreciate", "helpful", "love this",
      "great post", "awesome", "well said", "good point",
      "well done", "congrats", "good luck", "hope this helps",
      "you're right", "youre right", "wholesome", "solid advice",
      "this helped", "good idea", "makes sense", "fair point",
      "goated", "respect", "underrated", "i second this",
      "same here", "can confirm", "you should try", "i recommend",
      "check out", "you might like", "pro tip",
      "glad to hear", "glad you", "happy for you", "glad it worked",
      "helped me", "it worked", "saved me", "love it",
    ];

    // --- Curious: questions, seeking info ---
    const curious = [
      "how do", "how does", "how can", "how would",
      "how should", "what is", "what are", "what do", "what does",
      "why do", "why does", "why is", "why are", "why would", "why not",
      "can you explain", "eli5", "could someone", "anyone know",
      "does anyone", "is there a way", "how come", "wondering", "curious",
      "wait what", "wait really", "hold on", "is this real", "is this true",
      "can someone", "has anyone", "what if", "is it possible",
      "am i the only", "does this mean",
    ];

    let hostileScore = countMatches(lower, hostile);
    let sarcasticScore = countMatches(lower, sarcastic);
    let friendlyScore = countMatches(lower, friendly);
    let curiousScore = countMatches(lower, curious);

    // --- Contextual boosters ---

    // Exclamation marks + ALL CAPS words = aggressive (but need 3+ to trigger)
    if ((text.match(/!/g) || []).length >= 4) hostileScore++;
    if ((text.match(/\b[A-Z]{4,}\b/g) || []).length >= 3) hostileScore++;

    // Question marks = curious
    if ((text.match(/\?/g) || []).length >= 2) curiousScore++;

    // Rhetorical questions = sarcastic (not just any question)
    if (/how is this (even|still|a thing)/i.test(text)) sarcasticScore += 2;
    if (/\b(lol|lmao|bruh)\b/.test(lower) && /\?/.test(text)) sarcasticScore++;

    // Short imperative advice = friendly
    if (/^(use |try |just |get |learn |read |check |install |set up )/i.test(lower)) friendlyScore++;

    // Personal positive experience sharing = friendly (people sharing their story positively)
    if (/\b(i (did|got|had|went|made|started|finished|completed|graduated))\b/i.test(lower) &&
        /\b(helped|worked|glad|lucky|happy|great|good|love|enjoy|worth|recommend|appreciate)\b/i.test(lower))
      friendlyScore += 2;

    // Sharing own experience in support = friendly (not hostile)
    if (/\b(my experience|in my case|for me|personally|i can say)\b/i.test(lower))
      friendlyScore++;

    // Longer comments with no hostile words are usually thoughtful, not hostile
    if (wordCount > 60 && hostileScore <= 1 && friendlyScore > 0)
      hostileScore = 0;

    const max = Math.max(hostileScore, sarcasticScore, friendlyScore, curiousScore);
    let label = "NEUTRAL", cls = "neutral";
    if (max > 0) {
      if (hostileScore === max) { label = "HOSTILE"; cls = "hostile"; }
      else if (sarcasticScore === max) { label = "SARCASTIC"; cls = "sarcastic"; }
      else if (friendlyScore === max) { label = "FRIENDLY"; cls = "friendly"; }
      else if (curiousScore === max) { label = "CURIOUS"; cls = "curious"; }
    }
    return { label, cls, type: detectCommentType(text, lower, wordCount) };
  }

  // ===== Comment Type Detector — tells AI WHAT KIND of comment this is =====
  function detectCommentType(text, lower, wordCount) {
    const types = [];

    // Question — asking something (need actual question structure, not just any ?)
    const questionMarks = (text.match(/\?/g) || []).length;
    if (questionMarks >= 1 && (
      /^(how|what|why|where|when|who|is |are |do |does |can |could |should |would |has |have |did )/i.test(text.trim()) ||
      /\b(anyone know|does anyone|has anyone|can someone|could someone|is there|how do i|how can i)\b/i.test(lower)
    )) types.push("question");

    // Advice / recommendation
    if (/\b(you should|i recommend|i suggest|pro tip|make sure|dont forget|don't forget|you need to|you gotta|you could try|you might want|just do|go with|switch to|look into|i'd suggest|i would suggest|my advice)\b/i.test(lower))
      types.push("advice");

    // Personal story / anecdote (sharing experience)
    if (/\b(i (did|had|was|went|got|made|used to|remember|started)|happened to me|my experience|when i was|one time|last year|last month|years ago|i once|story time|true story|same thing happened|i went through|i worked|i studied|i graduated|i finished|i completed)\b/i.test(lower))
      types.push("story");

    // Technical / code-related
    if (/```/.test(text) || /\b(function |const |let |var |import |class |def |return |console\.|print\(|sudo |npm |pip |git |docker |api |endpoint|database|query|stack trace|debug)\b/i.test(lower))
      types.push("technical");

    // Joke / humor
    if ((/\b(lmao|lol|rofl|im dead|i'm dead|haha|bro what|sent me|wheeze)\b/i.test(lower) ||
      /\b(plot twist|the real .+ is|inb4|breaking news)\b/i.test(lower)) &&
      wordCount < 60)
      types.push("joke");

    // Rant / venting
    if (wordCount > 40 && (
      /\b(sick of|tired of|fed up|i hate|i cant stand|drives me crazy|so frustrating|rant|vent|why the hell|why tf|pisses me off|infuriating|unacceptable|ridiculous)\b/i.test(lower) ||
      (text.match(/!/g) || []).length >= 4
    )) types.push("rant");

    // Agreement / support (explicit + implicit via supportive experience sharing)
    if (/\b(exactly|agreed|facts|fr fr|no cap|100%|preach|say it louder|underrated comment|this is the way|couldn't agree more|on point|spot on|nailed it|right on|so true|i agree|totally agree)\b/i.test(lower))
      types.push("agreement");
    // Implicit agreement: sharing a supporting personal experience
    if (types.includes("story") && !types.includes("agreement") &&
        /\b(helped|worked|glad|lucky|happy|great|worth|love|enjoy|recommend|appreciate|positive|success|it worked out|no regrets)\b/i.test(lower))
      types.push("agreement");

    // Disagreement / pushback
    if (/\b(nah|disagree|hard disagree|not really|not true|actually no|thats not|that's not|bad take|counterpoint|on the other hand|i dont think|i don't think|you're missing|youre missing|i disagree)\b/i.test(lower))
      types.push("disagreement");

    // Correction / fact-check
    if (/\b(well actually|correction|fyi|for your info|fun fact|technically|slight correction|not quite|close but|source:|sources:)\b/i.test(lower))
      types.push("correction");

    // Short reaction (under 12 words, no real substance)
    if (wordCount <= 12 && types.length === 0)
      types.push("reaction");

    // Long detailed comment
    if (wordCount > 100)
      types.push("detailed");

    return types.length > 0 ? types : ["general"];
  }

  // ===== Reply Tracker =====
  let repliedCommentKeys = new Set();
  (async () => {
    const { repliedComments = [] } = await chrome.storage.local.get("repliedComments");
    repliedCommentKeys = new Set(repliedComments);
  })();

  function getCommentKey(comment, subreddit) {
    return (subreddit || "") + "::" + (comment.author || "") + "::" + (comment.text || "").slice(0, 80);
  }

  async function markCommentReplied(comment, subreddit) {
    const key = getCommentKey(comment, subreddit);
    repliedCommentKeys.add(key);
    const { repliedComments = [] } = await chrome.storage.local.get("repliedComments");
    repliedComments.push(key);
    // Cap at 2000
    if (repliedComments.length > 2000) repliedComments.splice(0, repliedComments.length - 2000);
    await chrome.storage.local.set({ repliedComments });
  }

  // ===== Favorite Subreddits =====
  const favSubsContainer = document.getElementById("fav-subs");
  const favSubBtn = document.getElementById("fav-sub-btn");

  async function loadFavSubs() {
    const { favSubreddits = [] } = await chrome.storage.local.get("favSubreddits");
    favSubsContainer.innerHTML = "";
    if (favSubreddits.length === 0) {
      favSubsContainer.style.display = "none";
      return;
    }
    favSubsContainer.style.display = "flex";
    favSubreddits.forEach((sub) => {
      const chip = document.createElement("button");
      chip.className = "fav-sub-chip";
      chip.textContent = "r/" + sub;
      chip.addEventListener("click", () => {
        subredditInput.value = sub;
        checkSubredditRules();
      });
      // Right-click to remove
      chip.addEventListener("contextmenu", async (e) => {
        e.preventDefault();
        const { favSubreddits: current = [] } = await chrome.storage.local.get("favSubreddits");
        const updated = current.filter((s) => s !== sub);
        await chrome.storage.local.set({ favSubreddits: updated });
        showToast("Removed r/" + sub);
        loadFavSubs();
      });
      chip.title = "Click to use, right-click to remove";
      favSubsContainer.appendChild(chip);
    });
  }
  loadFavSubs();

  favSubBtn?.addEventListener("click", async () => {
    const sub = subredditInput.value.trim().replace(/^r\//, "");
    if (!sub) { showToast("Enter a subreddit first."); return; }
    const { favSubreddits = [] } = await chrome.storage.local.get("favSubreddits");
    if (favSubreddits.includes(sub)) { showToast("Already in favorites."); return; }
    favSubreddits.push(sub);
    await chrome.storage.local.set({ favSubreddits });
    showToast("Added r/" + sub + " to favorites!");
    loadFavSubs();
  });

  // ===== Read Page (extracted into reusable function) =====
  const readPageText = document.getElementById("read-page-text");

  async function readPage() {
    readPageBtn.disabled = true;
    readPageBtn.className = "read-page-btn";
    readPageText.textContent = "Reading page...";
    readPageStatus.textContent = "";

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (!tab?.url || !tab.url.match(/^https?:\/\/(www\.|old\.|new\.|sh\.)?reddit\.com\//)) {
        readPageBtn.className = "read-page-btn errored";
        readPageText.textContent = "Not a Reddit page";
        return;
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });

      const data = results?.[0]?.result;
      if (!data || (!data.topicContext && !data.isSubmitPage)) {
        readPageBtn.className = "read-page-btn errored";
        readPageText.textContent = "Could not read page";
        return;
      }

      lastPageData = data;

      if (data.subreddit) subredditInput.value = data.subreddit;
      topicInput.value = data.topicContext;

      // ===== Submit/Create page — Full Post Mode =====
      if (data.isSubmitPage) {
        isFullPostMode = true;
        currentMode = "fullpost";
        // Dim mode buttons and show fullpost label
        modeBtns.forEach((b) => {
          b.classList.remove("active");
          b.style.opacity = "0.4";
          b.style.pointerEvents = "none";
        });
        // Clear useless topic, keep subreddit
        topicInput.value = "";
        topicInput.placeholder = "What do you want to post about?";
        // Hide comment picker entirely
        commentPicker.style.display = "none";
        // Update generate button text
        generateBtn.textContent = "Generate Full Post";
        // Done — skip comment processing
        readPageBtn.className = "read-page-btn loaded";
        readPageText.textContent = "Refresh";
        readPageStatus.textContent = data.subreddit ? "r/" + data.subreddit + " · Full Post Mode" : "Full Post Mode";
        checkSubredditRules();
        updateQuickReactionsVisibility();

        return;
      }

      // Reset fullpost mode when on a non-submit page
      if (isFullPostMode) {
        isFullPostMode = false;
        modeBtns.forEach((b) => {
          b.style.opacity = "";
          b.style.pointerEvents = "";
        });
        generateBtn.textContent = "Generate";
      }

      if (data.isCommentPermalink) {
        modeBtns.forEach((b) => b.classList.remove("active"));
        const commentBtn = document.querySelector('[data-mode="comment"]');
        if (commentBtn) {
          commentBtn.classList.add("active");
          currentMode = "comment";
        }
      }

      // Auto-detect OP: if logged-in user matches post author
      isUserOP = !!(data.loggedInUser && data.opUsername && data.loggedInUser === data.opUsername);

      selectedCommentIdx = "";
      commentsExpanded = false;
      if (commentClearBtn) commentClearBtn.style.display = "none";
      commentListEl.innerHTML = "";

      if (data.allComments && data.allComments.length > 0) {
        const total = data.allComments.length;
        commentCountEl.textContent = total;

        data.allComments.forEach((c, i) => {
          const item = createCommentCard(c, i);
          if (i >= INITIAL_VISIBLE) item.style.display = "none";
          commentListEl.appendChild(item);
        });

        if (total > INITIAL_VISIBLE) {
          commentShowMore.textContent = "Show all " + total + " comments";
          commentShowMore.style.display = "block";
          commentListEl.classList.add("collapsed");
        } else {
          commentShowMore.style.display = "none";
          commentListEl.classList.remove("collapsed");
        }

        commentPicker.style.display = "block";

        if (data.isCommentPermalink && data.focusedComment) {
          const matchIdx = data.allComments.findIndex((c) => c.text === data.focusedComment);
          if (matchIdx !== -1) {
            const targetItem = commentListEl.querySelector(`[data-idx="${matchIdx}"]`);
            if (targetItem) {
              targetItem.classList.add("selected");
              targetItem.style.display = "";
              selectedCommentIdx = matchIdx.toString();
              commentClearBtn.style.display = "inline";
            }
          }
        }
      } else {
        commentPicker.style.display = "block";
        commentCountEl.textContent = "0";
        commentListEl.innerHTML = '<div class="empty-state small"><p>No comments found on this page.</p></div>';
        commentShowMore.style.display = "none";
      }

      // ===== Improvement #3: Green dot + Refresh text =====
      readPageBtn.className = "read-page-btn loaded";
      readPageText.textContent = "Refresh";
      readPageStatus.textContent = data.subreddit ? "r/" + data.subreddit : "";

      // Check subreddit rules
      checkSubredditRules();
      // Update quick reactions visibility
      updateQuickReactionsVisibility();
    } catch (err) {
      readPageBtn.className = "read-page-btn errored";
      readPageText.textContent = "Error reading page";
    } finally {
      readPageBtn.disabled = false;
    }
  }

  readPageBtn?.addEventListener("click", readPage);

  // ===== Active Intent (Phase 1) =====
  // When the popup opens from a Reddit-page trigger, an Intent is staged in
  // chrome.storage.session. Read it, show banner, auto-fill the Generate tab.
  // The intent stays in storage until the user dismisses the banner — so an
  // accidental popup close doesn't lose state.
  let activeIntentApplied = null;

  function intentBannerClear() {
    const banner = document.getElementById("intent-banner");
    if (banner) banner.style.display = "none";
    activeIntentApplied = null;
    chrome.storage.session?.remove?.("activeIntent").catch(() => {});
    try { chrome.action?.setBadgeText?.({ text: "" }); } catch (_) {}
  }

  function showIntentBanner(intent) {
    const banner = document.getElementById("intent-banner");
    if (!banner) return;
    const label = banner.querySelector(".intent-banner-label");
    const ctx = banner.querySelector(".intent-banner-context");
    const verbMap = { post: "Posting", comment: "Commenting", reply: "Replying" };
    const verb = verbMap[intent.mode] || "Generating";
    const subText = intent.subreddit ? ` in r/${intent.subreddit}` : "";
    label.textContent = `▸ ${verb}${subText}`;

    let contextLine = "";
    if (intent.mode === "reply" && intent.parentComment?.author) {
      const snip = (intent.parentComment.text || "").slice(0, 90);
      contextLine = `to u/${intent.parentComment.author}${snip ? ': "' + snip + (intent.parentComment.text.length > 90 ? "…" : "") + '"' : ""}`;
    } else if (intent.postTitle) {
      const t = intent.postTitle.slice(0, 100);
      contextLine = `"${t}${intent.postTitle.length > 100 ? "…" : ""}"`;
    } else if (intent.flavor === "promote") {
      contextLine = "Promotion mode";
    }
    ctx.textContent = contextLine;
    banner.style.display = "flex";
  }

  function applyIntent(intent) {
    activeIntentApplied = intent;
    showIntentBanner(intent);

    // Phase 4: honour intent.flavor (defaults to "context")
    if (intent.flavor === "promote") {
      const promoteRadio = document.querySelector('input[name="flavor"][value="promote"]');
      if (promoteRadio) {
        promoteRadio.checked = true;
        setFlavor("promote");
      }
    }

    // Switch to Generate tab
    const generateTabBtn = document.querySelector('.tab-btn[data-tab="generate"]');
    generateTabBtn?.click();

    // Map intent mode -> Generate-tab mode bar (reply maps to comment)
    const intentToMode = { post: "post", comment: "comment", reply: "comment" };
    const targetMode = intentToMode[intent.mode];
    if (targetMode) {
      const modeBtn = document.querySelector(`.mode-btn[data-mode="${targetMode}"]`);
      if (modeBtn) modeBtn.click();
    }

    // Fill subreddit
    if (intent.subreddit && subredditInput) {
      subredditInput.value = intent.subreddit;
    }

    // Fill topic with available context (overwrites if intent is fresh)
    if (topicInput && (intent.postTitle || intent.postBody || intent.parentComment)) {
      let topic = "";
      if (intent.postTitle) topic += "Post: " + intent.postTitle + "\n";
      if (intent.postBody) {
        const trimmed = intent.postBody.length > 1500
          ? intent.postBody.slice(0, 1500) + "..."
          : intent.postBody;
        topic += "Body: " + trimmed + "\n";
      }
      if (intent.parentComment) {
        topic += `\n[REPLY TO THIS COMMENT]: ${intent.parentComment.text || ""}\n`;
      }
      topicInput.value = topic.trim();
    }
  }

  document.getElementById("intent-banner-close")?.addEventListener("click", intentBannerClear);

  // ===== Phase 4: Flavor (context | promote) state + promote UI =====
  let currentFlavor = "context";
  let currentPromoStyle = "subtle";
  let activeProject = null;
  let activeRules = null;
  let rulesFetchedForSub = "";

  const promoteBlock = document.getElementById("promote-block");
  const promoteProjectPreview = document.getElementById("promote-project-preview");
  const promoteRulesEl = document.getElementById("promote-rules");
  const flavorRadios = document.querySelectorAll('input[name="flavor"]');
  const promoStyleBtns = document.querySelectorAll(".promo-style-btn");
  const flavorPromoteLock = document.getElementById("flavor-promote-lock");

  async function loadActiveProject() {
    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    activeProject = activeProjectId ? projects[activeProjectId] : null;
    renderProjectPreview();
  }

  function renderProjectPreview() {
    if (!promoteProjectPreview) return;
    if (!activeProject || !activeProject.pitch) {
      promoteProjectPreview.innerHTML = `<span class="preview-empty">No project set. Open Settings to define what you're promoting.</span>`;
      return;
    }
    const url = activeProject.url ? ` · <a href="${activeProject.url}" target="_blank" rel="noopener">${activeProject.url}</a>` : "";
    promoteProjectPreview.innerHTML = `
      <div><span class="preview-name">${escapeHtml(activeProject.name || "Untitled")}</span>${url}</div>
      <div>${escapeHtml(activeProject.pitch)}</div>
    `;
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
  }

  async function refreshRulesIfNeeded() {
    const sub = (subredditInput.value || "").trim().replace(/^r\//, "");
    if (!sub) {
      activeRules = null;
      renderRules();
      return;
    }
    if (sub === rulesFetchedForSub && activeRules) {
      renderRules();
      return;
    }
    rulesFetchedForSub = sub;
    promoteRulesEl.innerHTML = `<span class="promote-rules-empty">Loading rules for r/${escapeHtml(sub)}…</span>`;
    try {
      const res = await chrome.runtime.sendMessage({ type: "getSubredditRules", subreddit: sub });
      if (res?.success) {
        activeRules = res.rules;
      } else {
        activeRules = [];
      }
    } catch (_) {
      activeRules = [];
    }
    renderRules();
  }

  function renderRules() {
    if (!promoteRulesEl) return;
    if (!activeRules || activeRules.length === 0) {
      promoteRulesEl.innerHTML = `<span class="promote-rules-empty">No rules loaded for this subreddit.</span>`;
      return;
    }
    promoteRulesEl.innerHTML = "";
    activeRules.slice(0, 8).forEach((r) => {
      const chip = document.createElement("span");
      chip.className = "promote-rule-chip" + (r.forbidsPromotion ? " forbids-promo" : "");
      chip.textContent = (r.forbidsPromotion ? "⚠ " : "") + (r.shortName || "Rule");
      if (r.description) chip.title = r.description;
      promoteRulesEl.appendChild(chip);
    });
  }

  function rulesForbidPromotion() {
    return Array.isArray(activeRules) && activeRules.some((r) => r.forbidsPromotion);
  }

  function applyFlavorVisibility() {
    if (!promoteBlock) return;
    promoteBlock.style.display = currentFlavor === "promote" ? "block" : "none";
    if (currentFlavor === "promote") {
      loadActiveProject();
      refreshRulesIfNeeded();
    }
  }

  async function setFlavor(value) {
    // PRO gate
    if (value === "promote") {
      const status = await chrome.runtime.sendMessage({ type: "getPremiumStatus" }).catch(() => null);
      if (status && status.isPremium === false) {
        showUpgradeModal?.();
        // Revert radio selection
        const ctxRadio = document.querySelector('input[name="flavor"][value="context"]');
        if (ctxRadio) ctxRadio.checked = true;
        return;
      }
    }
    currentFlavor = value;
    applyFlavorVisibility();
  }

  flavorRadios.forEach((r) => {
    r.addEventListener("change", () => { if (r.checked) setFlavor(r.value); });
  });

  promoStyleBtns.forEach((b) => {
    b.addEventListener("click", () => {
      promoStyleBtns.forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      currentPromoStyle = b.dataset.style;
    });
  });

  // When subreddit changes, refresh rules if we're in promote mode
  subredditInput?.addEventListener("change", () => {
    if (currentFlavor === "promote") refreshRulesIfNeeded();
  });

  // Soft-block check before generating
  async function checkPromoSoftBlock() {
    if (currentFlavor !== "promote") return true;
    if (currentPromoStyle === "direct" && rulesForbidPromotion()) {
      const ok = confirm(
        `r/${rulesFetchedForSub} has rules against self-promotion.\n\nSwitch to Subtle or Story to stay safe, or click OK to override (risk of removal/ban).`
      );
      return ok;
    }
    return true;
  }

  // Expose for caller in handleGenerate path
  window.__kfGetActiveFlavor = () => ({
    flavor: currentFlavor,
    promoStyle: currentPromoStyle,
    projectId: activeProject?.id || "",
  });
  window.__kfPromoSoftBlock = checkPromoSoftBlock;

  // ===== Phase 3: stage a pending submission so the in-page observer can
  // upgrade the matching history entry to "posted" once Reddit renders the
  // new comment under our user. =====
  async function stagePendingSubmission({ generatedContent, mode, subreddit, intentId, parentRedditId }) {
    const submissionId = (crypto.randomUUID && crypto.randomUUID()) ||
      (Date.now() + "_" + Math.random().toString(36).slice(2, 10));

    // Append a draft entry to history so the user sees the in-flight item.
    const { history = [] } = await chrome.storage.local.get("history");
    const entry = {
      id: submissionId,
      text: (generatedContent || "").slice(0, 500),
      generatedContent: generatedContent || "",
      mode,
      subreddit: (subreddit || "").replace(/^r\//, ""),
      tone: toneSelect?.value || "default",
      date: new Date().toISOString(),
      status: "draft",
      source: intentId ? "trigger" : "popup",
      intentId: intentId || null,
      parentRedditId: parentRedditId || null,
      upvotes: null,
    };
    history.unshift(entry);
    if (history.length > 500) history.length = 500;
    await chrome.storage.local.set({ history });

    await chrome.storage.session.set({
      pendingSubmission: {
        submissionId,
        expectedSubreddit: entry.subreddit,
        expectedMode: mode,
        stagedAt: Date.now(),
      },
    });
    return submissionId;
  }

  (async () => {
    try {
      const { activeIntent } = await chrome.storage.session.get("activeIntent");
      if (activeIntent) applyIntent(activeIntent);
    } catch (_) {}
  })();

  // ===== Improvement #3: Auto-read on popup open with non-Reddit state =====
  (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.url && tab.url.match(/^https?:\/\/(www\.|old\.|new\.|sh\.)?reddit\.com\//)) {
        readPage();
      } else {
        readPageBtn.className = "read-page-btn not-reddit";
        readPageText.textContent = "Not on Reddit";
        readPageStatus.textContent = "Open a Reddit page first";
      }
    } catch (_) {}
  })();

  // ===== Rebuild Topic Helper =====
  function rebuildTopic() {
    if (!lastPageData) return;

    let baseTopic = "";
    if (lastPageData.postTitle) baseTopic += "Post: " + lastPageData.postTitle + "\n";
    if (lastPageData.postBody) {
      const trimmed = lastPageData.postBody.length > 1500
        ? lastPageData.postBody.slice(0, 1500) + "..."
        : lastPageData.postBody;
      baseTopic += "Body: " + trimmed;
    }

    if (isUserOP) {
      baseTopic += "\n\n[YOU ARE THE OP OF THIS POST]";
    }

    const selectedIdx = selectedCommentIdx;
    if (selectedIdx === "") {
      // No comment selected — include top comments for general context
      if (lastPageData.allComments && lastPageData.allComments.length > 0) {
        baseTopic += "\n\nComments on this post:";
        lastPageData.allComments.slice(0, 15).forEach((c, i) => {
          const role = c.isOP ? " (OP)" : "";
          const trimmed = c.text.length > 300 ? c.text.slice(0, 300) + "..." : c.text;
          baseTopic += "\n" + (i + 1) + ". u/" + c.author + role + ": " + trimmed;
        });
      }
      topicInput.value = baseTopic.trim();
    } else {
      const comment = lastPageData.allComments[parseInt(selectedIdx)];
      const commenterLabel = comment.isOP ? "(OP)" : "(commenter)";

      // Collect indices of comments in the parent chain so we can show them in full
      const parentAuthors = new Set();
      if (comment.parentChain && comment.parentChain.length > 0) {
        comment.parentChain.forEach((p) => parentAuthors.add(p.author + "::" + p.text.slice(0, 50)));
      }

      // Include ALL comments so the AI understands the full conversation
      let allCommentsContext = "";
      if (lastPageData.allComments && lastPageData.allComments.length > 1) {
        allCommentsContext += "\n\n[ALL COMMENTS ON THIS POST — read these to understand the full conversation]:";
        lastPageData.allComments.slice(0, 25).forEach((c, i) => {
          const role = c.isOP ? " (OP)" : "";
          const isSelected = i === parseInt(selectedIdx);
          const marker = isSelected ? " >>> [THIS IS THE COMMENT YOU ARE REPLYING TO]" : "";
          // Show parent chain comments and selected comment in full, others trimmed
          const isInChain = parentAuthors.has(c.author + "::" + c.text.slice(0, 50));
          const maxLen = (isSelected || isInChain) ? 800 : 300;
          const trimmed = c.text.length > maxLen ? c.text.slice(0, maxLen) + "..." : c.text;
          allCommentsContext += "\n" + (i + 1) + ". u/" + c.author + role + ": " + trimmed + marker;
        });
        allCommentsContext += "\n--- end of all comments ---";
      }

      // Direct parent chain for the selected comment — show FULL text
      let threadContext = "";
      if (comment.parentChain && comment.parentChain.length > 0) {
        threadContext += "\n\n[DIRECT THREAD CONTEXT — parent comments above the one you're replying to]:";
        comment.parentChain.forEach((p) => {
          const role = p.isOP ? " (OP)" : "";
          threadContext += "\n--- u/" + p.author + role + " wrote:\n" + p.text;
        });
        threadContext += "\n--- end of thread context ---";
      }

      // Detect comment sentiment + type for AI context
      const commentAnalysis = detectSentiment(comment.text);
      const metaTag = "[COMMENT ANALYSIS: sentiment=" + commentAnalysis.label +
        ", type=" + commentAnalysis.type.join("+") + "]";

      topicInput.value = baseTopic.trim() + allCommentsContext + threadContext +
        "\n\n" + metaTag +
        "\n[REPLY TO THIS COMMENT by u/" + comment.author + " " + commenterLabel + "]: " + comment.text;

      modeBtns.forEach((b) => b.classList.remove("active"));
      const commentBtn = document.querySelector('[data-mode="comment"]');
      if (commentBtn) {
        commentBtn.classList.add("active");
        currentMode = "comment";
      }
    }
    updateQuickReactionsVisibility();
  }

  // ===== Create Comment Card =====
  function createCommentCard(c, i) {
    const item = document.createElement("div");
    item.className = "comment-item";
    item.dataset.idx = i.toString();

    // Check if already replied
    const commentKey = getCommentKey(c, lastPageData?.subreddit || "");
    if (repliedCommentKeys.has(commentKey)) {
      item.classList.add("replied");
    }

    const header = document.createElement("div");
    header.className = "comment-item-header";

    const authorSpan = document.createElement("span");
    authorSpan.className = "comment-author";
    authorSpan.textContent = "u/" + c.author;
    header.appendChild(authorSpan);

    if (c.isOP) {
      const tag = document.createElement("span");
      tag.className = "comment-tag op";
      tag.textContent = "OP";
      header.appendChild(tag);
    }

    // Sentiment badge
    const sentiment = detectSentiment(c.text);
    const sentimentTag = document.createElement("span");
    sentimentTag.className = "comment-tag sentiment-" + sentiment.cls;
    sentimentTag.textContent = sentiment.label;
    header.appendChild(sentimentTag);

    // Comment type badge (first non-general type)
    if (sentiment.type && sentiment.type[0] !== "general") {
      const typeTag = document.createElement("span");
      typeTag.className = "comment-tag type-" + sentiment.type[0];
      typeTag.textContent = sentiment.type[0].toUpperCase();
      header.appendChild(typeTag);
    }

    // Replied badge
    if (repliedCommentKeys.has(commentKey)) {
      const repliedTag = document.createElement("span");
      repliedTag.className = "comment-tag replied";
      repliedTag.textContent = "REPLIED";
      header.appendChild(repliedTag);
    }

    if (c.hasCode) {
      const tag = document.createElement("span");
      tag.className = "comment-tag code";
      tag.textContent = "CODE";
      header.appendChild(tag);
    }
    if (c.hasLinks) {
      const tag = document.createElement("span");
      tag.className = "comment-tag link";
      tag.textContent = "LINK";
      header.appendChild(tag);
    }
    if (c.hasQuote) {
      const tag = document.createElement("span");
      tag.className = "comment-tag quote";
      tag.textContent = "QUOTE";
      header.appendChild(tag);
    }

    const preview = document.createElement("div");
    preview.className = "comment-preview";
    const plainText = c.text
      .replace(/```[\s\S]*?```/g, " [code block] ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\n+/g, " ")
      .trim();
    preview.textContent = plainText;

    item.appendChild(header);
    item.appendChild(preview);

    // Click to select the comment
    item.addEventListener("click", (e) => {
      if (e.target.closest(".auto-reply-btn")) return; // don't select when clicking reply btn
      commentListEl.querySelectorAll(".comment-item").forEach((el) => el.classList.remove("selected"));
      item.classList.add("selected");
      selectedCommentIdx = i.toString();
      commentClearBtn.style.display = "inline";
      rebuildTopic();
    });

    // Auto-reply button — selects comment and immediately generates
    const autoReplyBtn = document.createElement("button");
    autoReplyBtn.className = "small-btn auto-reply-btn";
    autoReplyBtn.textContent = "Reply";
    autoReplyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Select this comment
      commentListEl.querySelectorAll(".comment-item").forEach((el) => el.classList.remove("selected"));
      item.classList.add("selected");
      selectedCommentIdx = i.toString();
      commentClearBtn.style.display = "inline";
      rebuildTopic();
      // Auto-generate reply
      doGenerate();
    });
    item.appendChild(autoReplyBtn);

    return item;
  }

  // ===== Show More / Show Less =====
  commentShowMore?.addEventListener("click", () => {
    const items = commentListEl.querySelectorAll(".comment-item");
    if (!commentsExpanded) {
      items.forEach((el) => (el.style.display = ""));
      commentListEl.classList.remove("collapsed");
      commentShowMore.textContent = "Show less";
      commentsExpanded = true;
    } else {
      items.forEach((el, i) => {
        if (i >= INITIAL_VISIBLE) {
          if (!el.classList.contains("selected")) el.style.display = "none";
        }
      });
      commentListEl.classList.add("collapsed");
      const total = lastPageData?.allComments?.length || 0;
      commentShowMore.textContent = "Show all " + total + " comments";
      commentsExpanded = false;
    }
  });

  // ===== Comment Clear Button =====
  commentClearBtn?.addEventListener("click", () => {
    commentListEl.querySelectorAll(".comment-item").forEach((el) => el.classList.remove("selected"));
    selectedCommentIdx = "";
    commentClearBtn.style.display = "none";
    rebuildTopic();
  });

  // ===== Dark Mode =====
  chrome.storage.local.get("darkMode", ({ darkMode }) => {
    if (darkMode) applyDark(true);
  });

  darkToggle?.addEventListener("click", () => {
    const isDark = document.body.classList.toggle("dark");
    applyDark(isDark);
    chrome.storage.local.set({ darkMode: isDark });
  });

  function applyDark(on) {
    document.body.classList.toggle("dark", on);
    iconSun.style.display = on ? "none" : "inline";
    iconMoon.style.display = on ? "inline" : "none";
  }

  // ===== Tab Switching =====
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      tabBtns.forEach((b) => b.classList.remove("active"));
      tabContents.forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("tab-" + btn.dataset.tab).classList.add("active");

      if (btn.dataset.tab === "history") { loadHistory(); loadTemplates(); }
      if (btn.dataset.tab === "more") loadPersonas();
    });
  });

  // ===== Mode Selector =====
  modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      modeBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentMode = btn.dataset.mode;
      updateQuickReactionsVisibility();
    });
  });

  // ===== Feature #1: Tone Selector — persist =====
  chrome.storage.local.get("selectedTone", ({ selectedTone }) => {
    if (selectedTone) toneSelect.value = selectedTone;
  });

  toneSelect?.addEventListener("change", () => {
    chrome.storage.local.set({ selectedTone: toneSelect.value });
  });

  // ===== Feature #7: Persona Selector — populate on load =====
  async function populatePersonaSelect() {
    const { personas = [] } = await chrome.storage.local.get("personas");
    const { selectedPersona = "" } = await chrome.storage.local.get("selectedPersona");
    personaSelect.innerHTML = '<option value="">None</option>';
    personas.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name;
      personaSelect.appendChild(opt);
    });
    if (selectedPersona) personaSelect.value = selectedPersona;
  }
  populatePersonaSelect();

  personaSelect?.addEventListener("change", () => {
    if (!isPremium && personaSelect.value) {
      personaSelect.value = "";
      showUpgradeModal();
      return;
    }
    chrome.storage.local.set({ selectedPersona: personaSelect.value });
  });

  // ===== Feature #11: Bulk Mode Toggle (premium gated) =====
  bulkToggle?.addEventListener("change", () => {
    if (!isPremium && bulkToggle.checked) {
      bulkToggle.checked = false;
      showUpgradeModal();
      return;
    }
    bulkHint.style.display = bulkToggle.checked ? "inline" : "none";
    subredditInput.placeholder = bulkToggle.checked
      ? "e.g. AskReddit, funny, pics"
      : "e.g. AskReddit, funny, todayilearned";
  });

  // ===== Feature #8: Quick Reactions =====
  function updateQuickReactionsVisibility() {
    quickReactions.style.display = currentMode === "comment" ? "block" : "none";
  }

  reactionBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.classList.contains("active")) {
        btn.classList.remove("active");
        selectedReaction = null;
      } else {
        reactionBtns.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        selectedReaction = btn.dataset.reaction;
      }
    });
  });

  // ===== Feature #14: Subreddit Rules Checker =====
  // ===== Improvement #5: Bold subreddit name in rules warning =====
  function checkSubredditRules() {
    const sub = subredditInput.value.trim().replace(/^r\//, "").toLowerCase();
    const rules = SUBREDDIT_RULES[sub];
    if (rules) {
      rulesText.innerHTML = "<strong>r/" + sub + ":</strong> " + rules;
      rulesWarning.style.display = "block";
    } else {
      rulesWarning.style.display = "none";
    }
  }

  // ===== Improvement #11: Subreddit Presets =====
  const SUBREDDIT_PRESETS = {
    askreddit: { mode: "titles", tone: "default" },
    showerthoughts: { mode: "titles", tone: "funny" },
    unpopularopinion: { mode: "titles", tone: "controversial" },
    todayilearned: { mode: "titles", tone: "informative" },
    tifu: { mode: "post", tone: "funny" },
    amitheasshole: { mode: "post", tone: "default" },
    nosleep: { mode: "post", tone: "default" },
    writingprompts: { mode: "post", tone: "default" },
    funny: { mode: "titles", tone: "funny" },
    memes: { mode: "titles", tone: "funny" },
    aww: { mode: "titles", tone: "wholesome" },
    changemyview: { mode: "post", tone: "informative" },
  };
  let lastAppliedPreset = "";

  function applySubredditPreset(sub) {
    const key = sub.toLowerCase();
    const preset = SUBREDDIT_PRESETS[key];
    if (!preset || lastAppliedPreset === key) return;
    lastAppliedPreset = key;

    // Apply mode
    modeBtns.forEach((b) => b.classList.remove("active"));
    const targetBtn = document.querySelector(`[data-mode="${preset.mode}"]`);
    if (targetBtn) {
      targetBtn.classList.add("active");
      currentMode = preset.mode;
    }

    // Apply tone
    toneSelect.value = preset.tone;
    chrome.storage.local.set({ selectedTone: preset.tone });

    updateQuickReactionsVisibility();
    showToast("r/" + sub + " — auto-set to " + preset.mode.charAt(0).toUpperCase() + preset.mode.slice(1) + " mode");
  }

  // Reset preset tracking on manual mode/tone change
  modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => { lastAppliedPreset = ""; });
  });
  toneSelect?.addEventListener("change", () => { lastAppliedPreset = ""; });

  subredditInput?.addEventListener("input", () => {
    checkSubredditRules();
    const sub = subredditInput.value.trim().replace(/^r\//, "");
    if (sub) applySubredditPreset(sub);
  });

  // ===== Generate =====
  generateBtn?.addEventListener("click", () => doGenerate());

  async function doGenerate(refinement) {
    const subreddit = subredditInput.value.trim();
    let topic = topicInput.value.trim();

    if (!subreddit) { showError("Please enter a subreddit."); return; }
    if (!topic) { showError("Please enter a topic or context."); return; }

    // Phase 4: soft-block + flavor params
    const okPromo = await (window.__kfPromoSoftBlock?.() ?? Promise.resolve(true));
    if (!okPromo) return;
    const flavorState = window.__kfGetActiveFlavor?.() || { flavor: "context" };

    // Inject available flairs for fullpost mode — live scrape from page
    if (currentMode === "fullpost") {
      let flairs = lastPageData?.availableFlairs || [];
      // If no flairs cached, scrape them now (blocking)
      if (flairs.length === 0) {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          // Step 1: click flair button to open picker
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              const buttons = document.querySelectorAll("button, [role='button']");
              for (const btn of buttons) {
                const t = btn.textContent.trim().toLowerCase();
                if (t.includes("add flair") || t === "flair") { btn.click(); return; }
              }
              const sel = document.querySelector("button[aria-label*='flair' i], [data-testid='post-flair-button']");
              if (sel) sel.click();
            },
          });
          // Step 2: wait for picker to render
          await new Promise(r => setTimeout(r, 800));
          // Step 3: scrape flair options and close picker
          const scrapeResults = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              const flairs = [];
              // Scrape all radio/option elements in the picker
              const sels = ["[role='radio']", "[role='option']", "[role='radiogroup'] label", "[role='listbox'] li"];
              for (const sel of sels) {
                const opts = document.querySelectorAll(sel);
                for (const opt of opts) {
                  // Get the clean text — try aria-label first, then textContent
                  let text = opt.getAttribute("aria-label") || opt.getAttribute("title") || "";
                  if (!text) {
                    // Get innermost text, skip icons/svgs
                    const clone = opt.cloneNode(true);
                    clone.querySelectorAll("svg, img, [aria-hidden='true']").forEach(e => e.remove());
                    text = clone.textContent.trim();
                  }
                  // Clean up
                  text = text.replace(/^\s*○\s*/, "").replace(/^\s*●\s*/, "").trim();
                  if (text && text.toLowerCase() !== "no flair" && text.length < 60 && text.length > 1 && !flairs.includes(text)) {
                    flairs.push(text);
                  }
                }
                if (flairs.length > 0) break;
              }
              // Close the picker
              const closeBtn = [...document.querySelectorAll("button")].find(b => {
                const t = b.textContent.trim().toLowerCase();
                const a = (b.getAttribute("aria-label") || "").toLowerCase();
                return t === "close" || t === "back" || a.includes("close") || a.includes("back");
              });
              if (closeBtn) closeBtn.click();
              else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
              return flairs;
            },
          });
          flairs = scrapeResults?.[0]?.result || [];
          if (flairs.length > 0 && lastPageData) {
            lastPageData.availableFlairs = flairs;
          }
        } catch (_) {}
      }
      if (flairs.length > 0) {
        topic += "\n\n[AVAILABLE FLAIRS]: " + flairs.join(", ");
      }
    }

    // Inject subreddit rules into topic
    const sub = subreddit.replace(/^r\//, "").toLowerCase();
    const rules = SUBREDDIT_RULES[sub];
    if (rules) {
      topic += "\n\n[SUBREDDIT RULES TO FOLLOW]: " + rules;
    }

    // Inject refinement
    if (refinement) {
      topic += "\n\n[REFINEMENT]: " + refinement;
    }

    hideError();
    resultsEl.style.display = "none";
    regenRow.style.display = "none";
    crossPostBtn.style.display = "none";
    crossPostResults.style.display = "none";
    loadingEl.style.display = "flex";
    generateBtn.disabled = true;

    const tone = toneSelect.value;
    const personaId = personaSelect.value;
    const reaction = currentMode === "comment" ? selectedReaction : null;

    // Feature #11: Bulk Mode
    if (bulkToggle.checked && !refinement) {
      const subreddits = subreddit.split(",").map(s => s.trim()).filter(s => s);
      if (subreddits.length < 2) {
        showError("Bulk mode needs at least 2 comma-separated subreddits.");
        loadingEl.style.display = "none";
        generateBtn.disabled = false;
        return;
      }

      try {
        const response = await chrome.runtime.sendMessage({
          type: "bulkGenerate",
          subreddits,
          topic: topicInput.value.trim(),
          mode: currentMode,
          tone,
          personaId: personaId || undefined,
        });

        if (response.error) {
          if (response.premiumRequired) showUpgradeModal();
          showError(response.error);
        } else {
          displayBulkResults(response.bulkResults);
          // Log each to history
          for (const [sub, data] of Object.entries(response.bulkResults)) {
            if (data.results) {
              data.results.forEach(text => logToHistory(text, currentMode, sub, tone));
            }
          }
        }
      } catch (err) {
        showError("Failed to connect to background service.");
      } finally {
        loadingEl.style.display = "none";
        generateBtn.disabled = false;
      }
      return;
    }

    // Store params for regenerate
    lastGenParams = { subreddit, topic: topicInput.value.trim(), mode: currentMode, tone, personaId, reaction };

    try {
      const response = await chrome.runtime.sendMessage({
        type: "generate",
        subreddit,
        topic,
        mode: currentMode,
        tone,
        personaId: personaId || undefined,
        reaction: reaction || undefined,
        flavor: flavorState.flavor,
        promoStyle: flavorState.flavor === "promote" ? flavorState.promoStyle : undefined,
        projectId: flavorState.flavor === "promote" ? flavorState.projectId : undefined,
      });

      if (response.error) {
        if (response.limitReached || response.proRequired) {
          showUpgradeModal();
        }
        showError(response.error);
      } else {
        displayResults(response.results);
        regenRow.style.display = "flex";
        crossPostBtn.style.display = "block";

        // Show Dual AI indicator
        if (response.dualAi) {
          showToast("Dual AI active — Gemini analyzed, LLM wrote");
        } else if (response.dualAiError) {
          showToast("Dual AI failed: " + response.dualAiError + " (used single AI)");
        }

        // Log to history
        response.results.forEach(item => {
          const histText = item?._isFullPost
            ? "Title: " + item.title + "\nFlair: " + item.flair + "\n\n" + item.body
            : item;
          logToHistory(histText, currentMode, subreddit, tone);
        });

        // Refresh generation counter from actual backend state
        try {
          const freshStatus = await chrome.runtime.sendMessage({ type: "getPremiumStatus" });
          if (freshStatus) {
            dailyGenerations = freshStatus.dailyGenerations || 0;
            isPremium = !!freshStatus.isPremium;
          } else {
            dailyGenerations++;
          }
        } catch (_) {
          dailyGenerations++;
        }
        updateGenCounter();
      }
    } catch (err) {
      showError("Failed to connect to background service. Try reopening the extension.");
    } finally {
      loadingEl.style.display = "none";
      generateBtn.disabled = false;
    }
  }

  // ===== Feature #2: Regenerate =====
  regenBtn?.addEventListener("click", () => {
    if (!lastGenParams) return;
    subredditInput.value = lastGenParams.subreddit;
    topicInput.value = lastGenParams.topic;
    toneSelect.value = lastGenParams.tone || "default";
    doGenerate();
  });

  // ===== Feature #2: Refine =====
  refineBtn?.addEventListener("click", () => {
    const refinement = refineInput.value.trim();
    if (!refinement) { showToast("Enter a refinement instruction."); return; }
    if (!lastGenParams) { showToast("Generate something first."); return; }
    subredditInput.value = lastGenParams.subreddit;
    topicInput.value = lastGenParams.topic;
    toneSelect.value = lastGenParams.tone || "default";
    doGenerate(refinement);
    refineInput.value = "";
  });

  // ===== Display Results =====
  function displayResults(results) {
    // Dispatch fullpost results to dedicated renderer
    if (results.length === 1 && results[0]?._isFullPost) {
      displayFullPostResult(results[0]);
      return;
    }

    resultsList.innerHTML = "";
    resultsEl.style.display = "block";

    const hasSelectedComment = selectedCommentIdx !== "";
    const intentReplyTarget =
      activeIntentApplied?.mode === "reply" && activeIntentApplied?.parentComment
        ? activeIntentApplied.parentComment
        : null;
    const canReply = hasSelectedComment || !!intentReplyTarget;

    results.forEach((text) => {
      const card = document.createElement("div");
      card.className = "result-card";

      // Meta row: score bar + word count
      const score = computeHumanScore(text);
      const words = text.trim().split(/\s+/).length;
      const meta = document.createElement("div");
      meta.className = "result-meta";

      const scoreDiv = document.createElement("div");
      scoreDiv.className = "result-score";
      const bar = document.createElement("div");
      bar.className = "score-bar";
      const fill = document.createElement("div");
      fill.className = "score-fill " + (score >= 70 ? "green" : score >= 40 ? "yellow" : "red");
      fill.style.width = score + "%";
      bar.appendChild(fill);
      const pct = document.createElement("span");
      pct.className = "score-pct";
      pct.textContent = score + "%";
      scoreDiv.appendChild(bar);
      scoreDiv.appendChild(pct);

      // ===== Improvement #9: Character Count on Results =====
      const chars = text.length;
      const countEl = document.createElement("span");
      countEl.className = "result-count";
      if (currentMode === "titles") {
        const charClass = chars < 250 ? "char-green" : chars <= 300 ? "char-yellow" : "char-red";
        countEl.innerHTML = words + "w · <span class=\"" + charClass + "\">" + chars + "/300</span>";
      } else {
        countEl.textContent = words + "w · " + chars + "c";
      }

      meta.appendChild(scoreDiv);
      meta.appendChild(countEl);

      const textEl = document.createElement("div");
      textEl.className = "result-text";
      textEl.textContent = text;

      const actions = document.createElement("div");
      actions.className = "result-actions";

      const mkBtn = (label, cls, fn) => {
        const b = document.createElement("button");
        b.className = "act-btn" + (cls ? " " + cls : "");
        b.textContent = label;
        b.addEventListener("click", fn);
        return b;
      };

      actions.appendChild(mkBtn("Copy & Close", "green", async () => { await copyToClipboard(text); window.close(); }));
      actions.appendChild(mkBtn("Copy", "", () => copyToClipboard(text)));

      // Context-dependent primary action
      const sub = subredditInput.value.trim().replace(/^r\//, "");
      if (currentMode === "titles" && sub) {
        actions.appendChild(mkBtn("Post to Reddit", "primary", () => {
          window.open("https://www.reddit.com/r/" + encodeURIComponent(sub) + "/submit?title=" + encodeURIComponent(text), "_blank");
        }));
      } else if (currentMode === "post" && sub) {
        actions.appendChild(mkBtn("Post to Reddit", "primary", async () => {
          await copyToClipboard(text);
          showToast("Post body copied! Paste it on the submit page.");
          window.open("https://www.reddit.com/r/" + encodeURIComponent(sub) + "/submit", "_blank");
        }));
      }

      if (canReply && currentMode === "comment") {
        const replyBtn = mkBtn("Reply", "primary", async () => {
          replyBtn.disabled = true;
          replyBtn.textContent = "...";
          await replyOnReddit(text, replyBtn, intentReplyTarget);
          if (lastPageData && selectedCommentIdx !== "") {
            const comment = lastPageData.allComments[parseInt(selectedCommentIdx)];
            if (comment) {
              await markCommentReplied(comment, lastPageData.subreddit);
              const commentCard = commentListEl.querySelector(`[data-idx="${selectedCommentIdx}"]`);
              if (commentCard && !commentCard.classList.contains("replied")) {
                commentCard.classList.add("replied");
                const hdr = commentCard.querySelector(".comment-item-header");
                if (hdr && !hdr.querySelector(".comment-tag.replied")) {
                  const repliedTag = document.createElement("span");
                  repliedTag.className = "comment-tag replied";
                  repliedTag.textContent = "REPLIED";
                  hdr.appendChild(repliedTag);
                }
              }
            }
          }
        });
        actions.appendChild(replyBtn);
      }

      card.appendChild(meta);
      card.appendChild(textEl);
      card.appendChild(actions);
      resultsList.appendChild(card);
    });
  }

  // ===== Display Full Post Result =====
  function displayFullPostResult(result) {
    resultsList.innerHTML = "";
    resultsEl.style.display = "block";

    const card = document.createElement("div");
    card.className = "result-card fullpost-card";

    // Title section
    const titleSection = document.createElement("div");
    titleSection.className = "fullpost-section";
    const titleLabel = document.createElement("div");
    titleLabel.className = "fullpost-label-text";
    titleLabel.textContent = "TITLE";
    const titleText = document.createElement("div");
    titleText.className = "result-text";
    titleText.textContent = result.title;
    titleSection.appendChild(titleLabel);
    titleSection.appendChild(titleText);

    // Flair section
    const flairSection = document.createElement("div");
    flairSection.className = "fullpost-section";
    const flairLabel = document.createElement("div");
    flairLabel.className = "fullpost-label-text";
    flairLabel.textContent = "FLAIR";
    const flairText = document.createElement("div");
    flairText.className = "result-text";
    flairText.style.fontStyle = result.flair === "None" ? "italic" : "normal";
    flairText.style.color = result.flair === "None" ? "var(--text2)" : "var(--text)";
    flairText.textContent = result.flair;
    flairSection.appendChild(flairLabel);
    flairSection.appendChild(flairText);

    // Body section
    const bodySection = document.createElement("div");
    bodySection.className = "fullpost-section";
    const bodyLabel = document.createElement("div");
    bodyLabel.className = "fullpost-label-text";
    bodyLabel.textContent = "BODY";
    const bodyText = document.createElement("div");
    bodyText.className = "result-text";
    bodyText.textContent = result.body;

    // Human score for body
    const score = computeHumanScore(result.body);
    const words = result.body.trim().split(/\s+/).length;
    const meta = document.createElement("div");
    meta.className = "result-meta";
    const scoreDiv = document.createElement("div");
    scoreDiv.className = "result-score";
    const bar = document.createElement("div");
    bar.className = "score-bar";
    const fill = document.createElement("div");
    fill.className = "score-fill " + (score >= 70 ? "green" : score >= 40 ? "yellow" : "red");
    fill.style.width = score + "%";
    bar.appendChild(fill);
    const pct = document.createElement("span");
    pct.className = "score-pct";
    pct.textContent = score + "%";
    scoreDiv.appendChild(bar);
    scoreDiv.appendChild(pct);
    const countEl = document.createElement("span");
    countEl.className = "result-count";
    countEl.textContent = words + "w · " + result.body.length + "c";
    meta.appendChild(scoreDiv);
    meta.appendChild(countEl);

    bodySection.appendChild(meta);
    bodySection.appendChild(bodyText);

    card.appendChild(titleSection);
    card.appendChild(flairSection);
    card.appendChild(bodySection);

    // Actions
    const actions = document.createElement("div");
    actions.className = "result-actions";

    const mkBtn = (label, cls, fn) => {
      const b = document.createElement("button");
      b.className = "act-btn" + (cls ? " " + cls : "");
      b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };

    // Post to Reddit button — fills the current tab's submit form
    const postBtn = mkBtn("Post to Reddit", "primary", async () => {
      postBtn.disabled = true;
      postBtn.textContent = "Filling...";
      await fillSubmitPage(result);
      postBtn.textContent = "Filled!";
      setTimeout(() => { postBtn.textContent = "Post to Reddit"; postBtn.disabled = false; }, 3000);
    });
    actions.appendChild(postBtn);

    card.appendChild(actions);
    resultsList.appendChild(card);
  }

  // ===== Fill Submit Page (inject fullpost into Reddit's create post form) =====
  async function fillSubmitPage(result) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectFullPost,
        args: [result.title, result.body, result.flair],
      });
      showToast("Filled! Review and submit your post.");
    } catch (err) {
      showToast("Failed to fill: " + (err.message || "Unknown error"));
    }
  }

  // ===== Injected function: fills Reddit's submit form =====
  function injectFullPost(title, body, flair) {
    const isOldReddit = window.location.href.includes("old.reddit.com");

    // Helper: walk into shadow DOMs to find elements
    function deepQuery(root, selector) {
      const direct = root.querySelector(selector);
      if (direct) return direct;
      // Check shadow roots of custom elements
      const allEls = root.querySelectorAll("*");
      for (const el of allEls) {
        if (el.shadowRoot) {
          const found = el.shadowRoot.querySelector(selector);
          if (found) return found;
        }
      }
      return null;
    }

    // Helper: find element by placeholder text (checks textarea, input, and contenteditable)
    function findByPlaceholder(text) {
      const lower = text.toLowerCase();
      // Check textareas and inputs
      const inputs = document.querySelectorAll("textarea, input[type='text'], input:not([type])");
      for (const el of inputs) {
        const ph = (el.getAttribute("placeholder") || "").toLowerCase();
        if (ph.includes(lower)) return el;
      }
      // Check contenteditable divs with aria-label or data-placeholder
      const editables = document.querySelectorAll("[contenteditable='true']");
      for (const el of editables) {
        const aria = (el.getAttribute("aria-label") || "").toLowerCase();
        const dataph = (el.getAttribute("data-placeholder") || "").toLowerCase();
        const ph = (el.getAttribute("placeholder") || "").toLowerCase();
        if (aria.includes(lower) || dataph.includes(lower) || ph.includes(lower)) return el;
      }
      // Check shadow DOMs
      const customs = document.querySelectorAll("faceplate-textarea-input, shreddit-composer, shreddit-post-composer");
      for (const el of customs) {
        if (el.shadowRoot) {
          const inner = el.shadowRoot.querySelector("textarea, input, [contenteditable='true']");
          if (inner) {
            const ph = (inner.getAttribute("placeholder") || el.getAttribute("placeholder") || "").toLowerCase();
            if (ph.includes(lower)) return inner;
          }
        }
        // Also check the custom element's own attributes
        const ph = (el.getAttribute("placeholder") || "").toLowerCase();
        if (ph.includes(lower)) {
          const inner = el.querySelector("textarea, input, [contenteditable='true']");
          if (inner) return inner;
          return el;
        }
      }
      return null;
    }

    // Helper: find a button by its visible text content
    function findButtonByText(text) {
      const lower = text.toLowerCase();
      const buttons = document.querySelectorAll("button, [role='button']");
      for (const btn of buttons) {
        if (btn.textContent.trim().toLowerCase().includes(lower)) return btn;
      }
      // Check shadow DOMs
      const customs = document.querySelectorAll("*");
      for (const el of customs) {
        if (el.shadowRoot) {
          const btns = el.shadowRoot.querySelectorAll("button, [role='button']");
          for (const btn of btns) {
            if (btn.textContent.trim().toLowerCase().includes(lower)) return btn;
          }
        }
      }
      return null;
    }

    // Simulate real typing so Reddit's framework registers the content
    function simulateInput(el, text) {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      if (document.execCommand("insertText", false, text)) return true;
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      if (!el.textContent || el.textContent.trim().length === 0) el.textContent = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return true;
    }

    function setNativeValue(input, text) {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, "value"
      )?.set || Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value"
      )?.set;
      if (nativeSetter) nativeSetter.call(input, text);
      else input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function fillField(el, text) {
      if (!el) return false;
      const tag = el.tagName?.toUpperCase();
      if (tag === "TEXTAREA" || tag === "INPUT") {
        el.focus();
        setNativeValue(el, text);
      } else if (el.getAttribute("contenteditable") === "true" || el.isContentEditable) {
        simulateInput(el, text);
      } else {
        // Might be a custom element — look for inner editable
        const inner = el.querySelector("textarea, input, [contenteditable='true']");
        if (inner) return fillField(inner, text);
        return false;
      }
      return true;
    }

    // === Fill title ===
    if (isOldReddit) {
      const titleInput = document.querySelector("input[name='title'], #title-field textarea, textarea[name='title']");
      if (titleInput) { titleInput.focus(); setNativeValue(titleInput, title); }
    } else {
      // Strategy 1: Find by placeholder text "Title"
      let titleEl = findByPlaceholder("title");
      // Strategy 2: Explicit selectors
      if (!titleEl) {
        const sels = [
          "textarea[name='title']",
          "[data-testid='post-title-input']",
          "textarea[placeholder*='itle']",
          "input[placeholder*='itle']",
          "div[contenteditable='true'][aria-label*='itle']",
          "faceplate-textarea-input[name='title'] textarea",
        ];
        for (const s of sels) {
          titleEl = document.querySelector(s) || deepQuery(document, s);
          if (titleEl) break;
        }
      }
      fillField(titleEl, title);
    }

    // === Fill body ===
    if (isOldReddit) {
      const bodyEl = document.querySelector("textarea[name='text'], .usertext-edit textarea, #text-field textarea");
      if (bodyEl) { bodyEl.focus(); setNativeValue(bodyEl, body); }
    } else {
      // Strategy 1: Find by placeholder "body" or "Body text"
      let bodyEl = findByPlaceholder("body text") || findByPlaceholder("body");
      // Strategy 2: Find the rich text contenteditable editor (usually the second contenteditable on the page)
      if (!bodyEl) {
        const editables = document.querySelectorAll("div[contenteditable='true']");
        // The body editor is usually the larger one or the second one (first is title if contenteditable)
        for (const el of editables) {
          const aria = (el.getAttribute("aria-label") || "").toLowerCase();
          const role = el.getAttribute("role") || "";
          // Skip tiny elements (likely title)
          if (role === "textbox" || aria.includes("body") || aria.includes("post") || aria.includes("editor") || aria.includes("text")) {
            bodyEl = el;
            break;
          }
        }
        // If still not found, use the last contenteditable (body is usually after title)
        if (!bodyEl && editables.length > 0) {
          bodyEl = editables[editables.length - 1];
        }
      }
      // Strategy 3: Explicit selectors
      if (!bodyEl) {
        const sels = [
          "div[contenteditable='true'][data-lexical-editor]",
          "div[contenteditable='true'][role='textbox']",
          "shreddit-composer div[contenteditable='true']",
          "textarea[name='body']",
          "textarea[placeholder*='ody']",
        ];
        for (const s of sels) {
          bodyEl = document.querySelector(s) || deepQuery(document, s);
          if (bodyEl) break;
        }
      }
      fillField(bodyEl, body);
    }

    // === Try to select flair (best-effort) ===
    if (flair && flair !== "None") {
      setTimeout(() => {
        // Find flair button by text "Add flair" or "flair"
        let flairBtn = findButtonByText("add flair") || findButtonByText("flair");
        if (!flairBtn) {
          const sels = [
            "button[aria-label*='flair' i]",
            "[data-testid='post-flair-button']",
            "faceplate-tracker[noun='flair'] button",
            "faceplate-tracker[noun='post_flair'] button",
          ];
          for (const s of sels) {
            flairBtn = document.querySelector(s);
            if (flairBtn) break;
          }
        }
        if (!flairBtn) return;
        flairBtn.click();

        // Helper: close flair picker
        function closeFlairPicker() {
          const closeBtn = findButtonByText("close") || findButtonByText("back") ||
            document.querySelector("button[aria-label='Close' i]") ||
            document.querySelector("button[aria-label='Back' i]");
          if (closeBtn) { closeBtn.click(); return; }
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
          const backdrop = document.querySelector("[class*='overlay']") || document.querySelector("[class*='backdrop']");
          if (backdrop) backdrop.click();
        }

        // Helper: scrape all flair option texts from the open picker
        function scrapeFlairOptions() {
          const optionSelectors = [
            "[role='radio']",
            "[role='option']",
            "[role='radiogroup'] label",
            "[role='listbox'] button",
            "[role='listbox'] li",
            ".flair-selector li a",
            "[data-flair]",
          ];
          const flairs = [];
          for (const sel of optionSelectors) {
            const options = document.querySelectorAll(sel);
            for (const opt of options) {
              const text = (opt.getAttribute("title") || opt.getAttribute("data-flair") ||
                opt.textContent || "").trim();
              if (text && text.toLowerCase() !== "no flair" && !flairs.includes(text)) {
                flairs.push({ text, el: opt });
              }
            }
            if (flairs.length > 0) break;
          }
          return flairs;
        }

        // Wait for flair picker to open, then find best match
        setTimeout(() => {
          const available = scrapeFlairOptions();
          if (available.length === 0) {
            closeFlairPicker();
            return;
          }

          const lowerFlair = flair.toLowerCase();

          // 1. Exact match
          let best = available.find(f => f.text.toLowerCase() === lowerFlair);
          // 2. Partial match (flair contains or is contained)
          if (!best) best = available.find(f => f.text.toLowerCase().includes(lowerFlair) || lowerFlair.includes(f.text.toLowerCase()));
          // 3. Word overlap — pick flair sharing the most words with AI suggestion
          if (!best) {
            const flairWords = lowerFlair.split(/\s+/);
            let bestScore = 0;
            for (const f of available) {
              const words = f.text.toLowerCase().split(/\s+/);
              const overlap = flairWords.filter(w => words.includes(w)).length;
              if (overlap > bestScore) { bestScore = overlap; best = f; }
            }
            if (bestScore === 0) best = null;
          }

          if (best) {
            best.el.click();
            setTimeout(() => {
              const applyBtn = findButtonByText("apply") || findButtonByText("save") || findButtonByText("done");
              if (applyBtn) applyBtn.click();
            }, 400);
          } else {
            // No match at all — close picker
            closeFlairPicker();
          }
        }, 800);
      }, 500);
    }
  }

  // ===== Display Bulk Results =====
  function displayBulkResults(bulkResults) {
    resultsList.innerHTML = "";
    resultsEl.style.display = "block";
    regenRow.style.display = "none";
    crossPostBtn.style.display = "none";

    for (const [sub, data] of Object.entries(bulkResults)) {
      const group = document.createElement("div");
      group.className = "bulk-subreddit-group";
      const header = document.createElement("div");
      header.className = "bulk-subreddit-header";
      header.textContent = "r/" + sub;
      group.appendChild(header);

      if (data.error) {
        const errEl = document.createElement("div");
        errEl.className = "error-msg";
        errEl.textContent = data.error;
        group.appendChild(errEl);
      } else if (data.results) {
        data.results.forEach((text) => {
          const card = document.createElement("div");
          card.className = "result-card";

          const textEl = document.createElement("div");
          textEl.className = "result-text";
          textEl.textContent = text;

          const actions = document.createElement("div");
          actions.className = "result-actions";

          const mkBtn = (label, cls, fn) => {
            const b = document.createElement("button");
            b.className = "act-btn" + (cls ? " " + cls : "");
            b.textContent = label;
            b.addEventListener("click", fn);
            return b;
          };

          actions.appendChild(mkBtn("Copy", "", () => copyToClipboard(text)));
          actions.appendChild(mkBtn("Save", "", () => saveTemplate(text, currentMode, sub)));

          card.appendChild(textEl);
          card.appendChild(actions);
          group.appendChild(card);
        });
      }
      resultsList.appendChild(group);
    }
  }

  // ===== Edit Mode =====
  function enterEditMode(card, textEl, originalText) {
    if (card.querySelector(".edit-textarea")) return;

    textEl.style.display = "none";

    const textarea = document.createElement("textarea");
    textarea.className = "edit-textarea";
    textarea.value = originalText;

    const editActions = document.createElement("div");
    editActions.className = "edit-actions";

    const mkBtn = (label, cls, fn) => {
      const b = document.createElement("button");
      b.className = "act-btn" + (cls ? " " + cls : "");
      b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };

    const improveBtn = mkBtn("AI Improve", "primary", async () => {
      if (!isPremium) {
        showUpgradeModal();
        return;
      }
      improveBtn.disabled = true;
      improveBtn.textContent = "...";
      try {
        const response = await chrome.runtime.sendMessage({
          type: "aiImprove",
          text: textarea.value,
          subreddit: subredditInput.value.trim(),
        });
        if (response.error) {
          if (response.premiumRequired) showUpgradeModal();
          showToast("Error: " + response.error);
        } else {
          textarea.value = response.improved;
        }
      } catch (err) {
        showToast("Failed to improve.");
      } finally {
        improveBtn.disabled = false;
        improveBtn.textContent = "AI Improve";
      }
    });

    const doneBtn = mkBtn("Done", "green", () => {
      textEl.textContent = textarea.value;
      textEl.style.display = "";
      textarea.remove();
      editActions.remove();
      // Update score
      const scoreFill = card.querySelector(".score-fill");
      const scorePct = card.querySelector(".score-pct");
      if (scoreFill && scorePct) {
        const newScore = computeHumanScore(textarea.value);
        scorePct.textContent = newScore + "%";
        scoreFill.className = "score-fill " + (newScore >= 70 ? "green" : newScore >= 40 ? "yellow" : "red");
        scoreFill.style.width = newScore + "%";
      }
    });

    const cancelBtn = mkBtn("Cancel", "", () => {
      textEl.style.display = "";
      textarea.remove();
      editActions.remove();
    });

    editActions.appendChild(improveBtn);
    editActions.appendChild(doneBtn);
    editActions.appendChild(cancelBtn);

    const actionsRow = card.querySelector(".result-actions");
    card.insertBefore(textarea, actionsRow);
    card.insertBefore(editActions, actionsRow);
    textarea.focus();
  }

  // ===== Feature #5: Cross-Post Suggestions =====
  crossPostBtn?.addEventListener("click", async () => {
    crossPostBtn.disabled = true;
    crossPostBtn.textContent = "Finding subreddits...";
    crossPostResults.innerHTML = "";
    crossPostResults.style.display = "none";

    try {
      const response = await chrome.runtime.sendMessage({
        type: "crossPost",
        subreddit: subredditInput.value.trim(),
        topic: topicInput.value.trim(),
        mode: currentMode,
      });

      if (response.error) {
        showToast("Error: " + response.error);
      } else if (response.suggestions && response.suggestions.length > 0) {
        crossPostResults.style.display = "flex";
        response.suggestions.forEach((s) => {
          const chip = document.createElement("a");
          chip.className = "cross-post-chip";
          chip.href = "https://reddit.com/r/" + s.subreddit;
          chip.target = "_blank";
          chip.textContent = "r/" + s.subreddit;
          if (s.reason) {
            const reasonSpan = document.createElement("span");
            reasonSpan.className = "chip-reason";
            reasonSpan.textContent = s.reason;
            chip.append(" ", reasonSpan);
          }
          crossPostResults.appendChild(chip);
        });
      } else {
        showToast("No cross-post suggestions found.");
      }
    } catch (err) {
      showToast("Failed to get suggestions.");
    } finally {
      crossPostBtn.disabled = false;
      crossPostBtn.textContent = "Where else to post?";
    }
  });

  // ===== Reply Safety System =====
  const REPLY_COOLDOWN_SEC = 45; // seconds between auto-replies
  const REPLY_WARN_AFTER = 3;   // warn after this many replies per session
  const REPLY_HARD_LIMIT = 6;   // block after this many replies per session
  let lastReplyTime = 0;
  let sessionReplyCount = 0;
  let cooldownIntervals = [];

  function getReplyCooldownRemaining() {
    if (!lastReplyTime) return 0;
    const elapsed = (Date.now() - lastReplyTime) / 1000;
    return Math.max(0, Math.ceil(REPLY_COOLDOWN_SEC - elapsed));
  }

  function startCooldownTimer(btn, originalLabel) {
    // Each button gets its own interval
    const intervalId = setInterval(() => {
      const remaining = getReplyCooldownRemaining();
      if (remaining <= 0) {
        clearInterval(intervalId);
        cooldownIntervals = cooldownIntervals.filter(id => id !== intervalId);
        btn.textContent = originalLabel;
        btn.disabled = false;
      } else {
        btn.textContent = remaining + "s";
      }
    }, 1000);
    cooldownIntervals.push(intervalId);
  }

  // ===== Reply on Reddit =====
  async function replyOnReddit(text, btn, intentTarget) {
    const commentIdx = parseInt(selectedCommentIdx);
    const usingIntentTarget = !!(intentTarget && intentTarget.text);
    if (!usingIntentTarget && (isNaN(commentIdx) || !lastPageData)) {
      showToast("No comment selected to reply to.");
      return;
    }

    // Hard limit check
    if (sessionReplyCount >= REPLY_HARD_LIMIT) {
      showToast("Slow down! " + REPLY_HARD_LIMIT + " replies this session. Take a break to stay safe.");
      btn.textContent = "Reply";
      btn.disabled = false;
      return;
    }

    // Cooldown check
    const cooldown = getReplyCooldownRemaining();
    if (cooldown > 0) {
      showToast("Cooldown: wait " + cooldown + "s between replies to stay safe.");
      btn.textContent = cooldown + "s";
      startCooldownTimer(btn, "Reply");
      return;
    }

    // Warn after threshold
    if (sessionReplyCount >= REPLY_WARN_AFTER) {
      showToast("Careful — " + sessionReplyCount + " replies this session. Space them out!");
    }

    btn.disabled = true;
    btn.textContent = "Replying...";

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      // Resolve the target comment — either from the picker selection or from
      // an active Reply intent. Both paths feed text+author into injectReply,
      // which matches against the live DOM independently of any popup index.
      const selectedComment = usingIntentTarget
        ? null
        : lastPageData.allComments[commentIdx];
      const rawText = usingIntentTarget ? intentTarget.text : (selectedComment?.text || "");
      const commentText = rawText
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\*\*([^*]*)\*\*/g, "$1")
        .replace(/\*([^*]*)\*/g, "$1")
        .replace(/^>\s*/gm, "")
        .replace(/^[-*]\s+/gm, "")
        .replace(/^\d+\.\s+/gm, "")
        .replace(/\n+/g, " ")
        .trim();
      const commentAuthor = usingIntentTarget ? (intentTarget.author || "") : (selectedComment?.author || "");
      const idxArg = usingIntentTarget ? -1 : commentIdx;

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectReply,
        args: [idxArg, text, commentText, commentAuthor],
      });

      const result = results?.[0]?.result;
      if (result?.success) {
        btn.textContent = "Sent!";
        showToast("Auto-replying on Reddit...");
        // Stage tracking — the in-page observer will complete this when Reddit
        // renders the new comment with our user as author.
        await stagePendingSubmission({
          generatedContent: text,
          mode: "reply",
          subreddit: (
            lastPageData?.subreddit ||
            activeIntentApplied?.subreddit ||
            ""
          ).replace(/^r\//, ""),
          intentId: activeIntentApplied?.intentId,
          parentRedditId: usingIntentTarget
            ? (intentTarget.redditId || "")
            : (selectedComment?.redditId || ""),
        });
        // Start cooldown
        lastReplyTime = Date.now();
        sessionReplyCount++;
        // Disable all Reply buttons during cooldown
        document.querySelectorAll(".act-btn.primary").forEach((b) => {
          if (b.textContent === "Reply" || b.textContent === "Sent!") {
            b.disabled = true;
            startCooldownTimer(b, "Reply");
          }
        });
      } else {
        btn.textContent = "Reply";
        btn.disabled = false;
        showToast(result?.error || "Could not find the reply box.");
      }
    } catch (err) {
      btn.textContent = "Reply";
      btn.disabled = false;
      showToast("Failed: " + (err.message || "Unknown error"));
    }
  }

  function injectReply(commentIdx, replyText, commentText, commentAuthor) {
    const isOldReddit = window.location.href.includes("old.reddit.com");

    function findTargetComment() {
      // Strategy: first try to match by author + text content (most reliable),
      // then fall back to index-based matching with the same selectors as content.js

      if (isOldReddit) {
        const comments = document.querySelectorAll(".comment");

        // Try text match first
        if (commentText) {
          for (const el of comments) {
            const body = el.querySelector(".usertext-body .md")?.textContent?.trim() || "";
            const author = el.querySelector(".author")?.textContent?.trim() || "";
            if (body && body.includes(commentText.slice(0, 80)) && (!commentAuthor || author === commentAuthor)) return el;
          }
        }

        // Fallback: index match
        const seenTexts = new Set();
        let realIdx = 0;
        for (const el of comments) {
          const body = el.querySelector(".usertext-body .md")?.textContent?.trim() || "";
          if (body && !seenTexts.has(body)) {
            seenTexts.add(body);
            if (realIdx === commentIdx) return el;
            realIdx++;
          }
        }
      } else {
        // Use the SAME selectors as content.js to ensure index matches
        const commentEls = document.querySelectorAll(
          "shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]"
        );

        // Try text match first (most reliable — immune to selector ordering issues)
        if (commentText) {
          const snippet = commentText.slice(0, 80);
          for (const el of commentEls) {
            const bodyEl = el.querySelector('[slot="comment"]') ||
              el.querySelector("[data-testid='comment'] .md") ||
              el.querySelector(".md") || el.querySelector("p");
            const body = bodyEl?.textContent?.trim() || "";
            const author = el.getAttribute("author") ||
              el.querySelector("[slot='authorName']")?.textContent?.trim() || "";
            if (body && body.includes(snippet) && (!commentAuthor || author === commentAuthor)) return el;
          }
        }

        // Fallback: index match with same dedup logic as content.js
        const seenTexts = new Set();
        let realIdx = 0;
        for (const el of commentEls) {
          const bodyEl = el.querySelector('[slot="comment"]') ||
            el.querySelector("[data-testid='comment'] .md") ||
            el.querySelector(".md") || el.querySelector("p");
          const body = bodyEl?.textContent?.trim() || "";
          if (body && !seenTexts.has(body)) {
            seenTexts.add(body);
            if (realIdx === commentIdx) return el;
            realIdx++;
          }
        }
      }
      return null;
    }

    // Simulate real typing so Reddit's framework registers the content
    function simulateInput(el, text) {
      el.focus();

      // Select all existing content and replace it
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);

      // Use execCommand insertText — this triggers all React/framework input handlers
      if (document.execCommand("insertText", false, text)) {
        return true;
      }

      // Fallback: clipboard-based paste simulation
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      el.dispatchEvent(pasteEvent);

      // Final fallback: set textContent and fire every event Reddit might listen to
      if (!el.textContent || el.textContent.trim().length === 0) {
        el.textContent = text;
      }

      // Fire the full event chain
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("keyup", { bubbles: true }));
      return true;
    }

    function setNativeValue(textarea, text) {
      // React overrides the value setter — we need to call the native one
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, "value"
      )?.set || Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value"
      )?.set;
      if (nativeInputValueSetter) {
        nativeInputValueSetter.call(textarea, text);
      } else {
        textarea.value = text;
      }
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function fillEditor(targetComment) {
      if (isOldReddit) {
        const textarea = targetComment.querySelector(".usertext-edit textarea");
        if (textarea) {
          setNativeValue(textarea, replyText);
          textarea.focus();
          return true;
        }
        return false;
      }

      // New Reddit: contenteditable rich text editor
      const editor =
        targetComment.querySelector("[contenteditable='true']") ||
        targetComment.querySelector("div[role='textbox']") ||
        document.querySelector("div[contenteditable='true'][class*='comment']");
      if (editor) {
        simulateInput(editor, replyText);
        return true;
      }

      // Fallback: plain textarea (markdown mode)
      const textarea =
        targetComment.querySelector("textarea") ||
        document.querySelector("textarea[placeholder*='comment']");
      if (textarea) {
        textarea.focus();
        setNativeValue(textarea, replyText);
        return true;
      }

      return false;
    }

    // Find and click the submit/post button to actually send the reply
    function clickSubmit(targetComment) {
      if (isOldReddit) {
        const submitBtn = targetComment.querySelector(".usertext-edit button[type='submit'], .usertext-edit .save");
        if (submitBtn) { submitBtn.click(); return true; }
        return false;
      }

      // New Reddit: look for submit button in various locations
      // 1. Inside the comment's reply area
      const selectors = [
        "button[slot='submit-button']",
        "button[type='submit']",
        "faceplate-tracker[source='comment_submit'] button",
        "shreddit-composer button[submit]",
      ];
      for (const sel of selectors) {
        const btn = targetComment.querySelector(sel);
        if (btn) { btn.click(); return true; }
      }

      // 2. Look in shadow DOMs
      const composers = targetComment.querySelectorAll("shreddit-composer, shreddit-comment-composer, faceplate-form");
      for (const comp of composers) {
        if (comp.shadowRoot) {
          const btn = comp.shadowRoot.querySelector("button[type='submit'], button[slot='submit-button']");
          if (btn) { btn.click(); return true; }
        }
      }

      // 3. Broader search — find a button with text like "Comment", "Reply", "Submit" near the editor
      const allBtns = [
        ...targetComment.querySelectorAll("button"),
        ...document.querySelectorAll("shreddit-composer button, faceplate-form button"),
      ];
      for (const btn of allBtns) {
        const txt = btn.textContent.trim().toLowerCase();
        const label = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (
          (txt === "comment" || txt === "reply" || txt === "submit" || label === "submit" || label === "comment") &&
          !btn.disabled &&
          btn.offsetParent !== null // visible
        ) {
          btn.click();
          return true;
        }
      }

      return false;
    }

    try {
      const targetComment = findTargetComment();
      if (!targetComment) return { success: false, error: "Comment not found on page." };

      if (!isOldReddit) {
        targetComment.scrollIntoView({ behavior: "smooth", block: "center" });
      }

      // Click the reply button to open the editor
      if (isOldReddit) {
        const replyLink = targetComment.querySelector("a.reply-button, .flat-list a[onclick*='reply']");
        if (replyLink) replyLink.click();
      } else {
        const replyButton =
          targetComment.querySelector("button[aria-label='Reply'], button[slot='reply-button']") ||
          targetComment.querySelector("shreddit-comment-action-row")?.shadowRoot?.querySelector("button[aria-label='Reply']") ||
          [...targetComment.querySelectorAll("button")].find((b) =>
            b.textContent.trim().toLowerCase() === "reply" ||
            b.getAttribute("aria-label")?.toLowerCase() === "reply"
          );
        if (replyButton) replyButton.click();
      }

      // Poll for editor → fill text → click submit
      let attempts = 0;
      const maxAttempts = 15;
      const delay = isOldReddit ? 500 : 400;
      let filled = false;

      function poll() {
        attempts++;

        // Step 1: Fill the editor if not yet filled
        if (!filled) {
          if (fillEditor(targetComment)) {
            filled = true;
            // Wait for Reddit's framework to register the input before submitting
            setTimeout(() => submitPoll(0), 600);
            return;
          }
          if (attempts < maxAttempts) {
            setTimeout(poll, 300);
          } else {
            try {
              navigator.clipboard.writeText(replyText).then(() => {
                document.documentElement.setAttribute("data-reply-result",
                  JSON.stringify({ success: false, error: "Couldn't auto-fill. Text copied to clipboard — paste it manually!" }));
              }).catch(() => {
                document.documentElement.setAttribute("data-reply-result",
                  JSON.stringify({ success: false, error: "Reply box not found." }));
              });
            } catch (_) {
              document.documentElement.setAttribute("data-reply-result",
                JSON.stringify({ success: false, error: "Reply box not found. Copy the text manually." }));
            }
          }
        }
      }

      // Step 2: After filling, try to click submit
      function submitPoll(submitAttempts) {
        if (submitAttempts > 8) {
          // Filled but couldn't auto-submit
          document.documentElement.setAttribute("data-reply-result",
            JSON.stringify({ success: true, autoSubmitted: false }));
          return;
        }
        if (clickSubmit(targetComment)) {
          document.documentElement.setAttribute("data-reply-result",
            JSON.stringify({ success: true, autoSubmitted: true }));
        } else {
          setTimeout(() => submitPoll(submitAttempts + 1), 300);
        }
      }

      setTimeout(poll, delay);

      return { success: true, pending: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  // ===== Copy to Clipboard =====
  async function copyToClipboard(text) {
    await navigator.clipboard.writeText(text);
    showToast("Copied to clipboard!");
  }

  // ===== Save Template =====
  async function saveTemplate(text, mode, subreddit) {
    const template = {
      id: Date.now().toString(),
      text,
      mode,
      subreddit,
      date: new Date().toLocaleDateString(),
    };

    const { templates = [] } = await chrome.storage.local.get("templates");
    templates.unshift(template);
    await chrome.storage.local.set({ templates });
    showToast("Saved to templates!");
  }

  // ===== Load Templates =====
  async function loadTemplates() {
    const { templates = [] } = await chrome.storage.local.get("templates");

    if (templates.length === 0) {
      templatesEmpty.style.display = "block";
      templatesList.innerHTML = "";
      return;
    }

    templatesEmpty.style.display = "none";
    templatesList.innerHTML = "";

    templates.forEach((t) => {
      const card = document.createElement("div");
      card.className = "card";

      const meta = document.createElement("div");
      meta.className = "card-meta";
      const badge = document.createElement("span");
      badge.className = "card-badge";
      badge.textContent = t.mode + (t.subreddit ? " · r/" + t.subreddit : "");
      const date = document.createElement("span");
      date.className = "card-date";
      date.textContent = t.date;
      meta.appendChild(badge);
      meta.appendChild(date);

      const textEl = document.createElement("div");
      textEl.className = "card-text";
      textEl.textContent = t.text;

      const actions = document.createElement("div");
      actions.className = "card-actions";

      const mkBtn = (label, fn) => {
        const b = document.createElement("button");
        b.className = "act-btn";
        b.textContent = label;
        b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
        return b;
      };

      actions.appendChild(mkBtn("Copy", () => copyToClipboard(t.text)));
      actions.appendChild(mkBtn("Delete", () => deleteTemplate(t.id)));

      card.appendChild(meta);
      card.appendChild(textEl);
      card.appendChild(actions);
      card.addEventListener("click", () => copyToClipboard(t.text));
      templatesList.appendChild(card);
    });
  }

  // ===== Delete Template =====
  async function deleteTemplate(id) {
    const { templates = [] } = await chrome.storage.local.get("templates");
    const updated = templates.filter((t) => t.id !== id);
    await chrome.storage.local.set({ templates: updated });
    showToast("Template deleted.");
    loadTemplates();
  }

  // ===== Feature #13: Export Templates =====
  const exportTemplatesBtn = document.getElementById("export-templates-btn");
  if (exportTemplatesBtn) exportTemplatesBtn.addEventListener("click", async () => {
    const { templates = [] } = await chrome.storage.local.get("templates");
    if (templates.length === 0) {
      showToast("No templates to export.");
      return;
    }
    const blob = new Blob([JSON.stringify(templates, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "karma-farming-templates.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Templates exported!");
  });

  // ===== Feature #13: Import Templates =====
  const importFileInput = document.getElementById("import-file-input");
  const importTemplatesBtn = document.getElementById("import-templates-btn");
  if (importTemplatesBtn) importTemplatesBtn.addEventListener("click", () => {
    if (importFileInput) importFileInput.click();
  });

  if (importFileInput) importFileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    try {
      const text = await file.text();
      const imported = JSON.parse(text);
      if (!Array.isArray(imported)) {
        showToast("Invalid template file.");
        return;
      }

      const { templates = [] } = await chrome.storage.local.get("templates");
      const existingIds = new Set(templates.map((t) => t.id));

      // Merge with deduplication + sanitization
      let added = 0;
      for (const t of imported) {
        if (t.id && t.text && !existingIds.has(t.id)) {
          templates.push({
            id: String(t.id),
            text: String(t.text).slice(0, 5000),
            mode: ["titles", "post", "comment"].includes(t.mode) ? t.mode : "titles",
            subreddit: typeof t.subreddit === "string" ? t.subreddit.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 30) : "",
            date: typeof t.date === "string" ? t.date.slice(0, 20) : new Date().toLocaleDateString(),
          });
          existingIds.add(t.id);
          added++;
        }
      }

      await chrome.storage.local.set({ templates });
      showToast(`Imported ${added} template${added !== 1 ? "s" : ""}.`);
      loadTemplates();
    } catch (err) {
      showToast("Failed to import: invalid JSON.");
    }

    importFileInput.value = "";
  });

  // ===== Feature #4: Trending Topics =====
  const trendingSubreddit = document.getElementById("trending-subreddit");
  const trendingResults = document.getElementById("trending-results");
  const trendingLoading = document.getElementById("trending-loading");
  const trendingError = document.getElementById("trending-error");

  document.addEventListener("click", async (e) => {
    const trendingBtnEl = e.target.closest("#trending-btn");
    if (!trendingBtnEl) return;
    const sub = trendingSubreddit?.value?.trim();
    if (!sub) { if (trendingError) { trendingError.textContent = "Enter a subreddit."; trendingError.style.display = "block"; } return; }

    if (trendingError) trendingError.style.display = "none";
    if (trendingResults) trendingResults.style.display = "none";
    if (trendingLoading) trendingLoading.style.display = "flex";
    trendingBtnEl.disabled = true;

    try {
      const response = await chrome.runtime.sendMessage({
        type: "getTrending",
        subreddit: sub,
      });

      if (response.error) {
        trendingError.textContent = response.error;
        trendingError.style.display = "block";
      } else if (response.topics && response.topics.length > 0) {
        trendingResults.innerHTML = "";
        trendingResults.style.display = "flex";

        response.topics.forEach((t) => {
          const card = document.createElement("div");
          card.className = "trending-card";

          const title = document.createElement("div");
          title.className = "trending-card-title";
          title.textContent = t.title;

          const desc = document.createElement("div");
          desc.className = "trending-card-desc";
          desc.textContent = t.description;

          card.appendChild(title);
          card.appendChild(desc);

          // Click to use in Generate tab
          card.addEventListener("click", () => {
            subredditInput.value = sub.replace(/^r\//, "");
            topicInput.value = t.title + (t.description ? " — " + t.description : "");
            // Switch to Generate tab
            tabBtns.forEach((b) => b.classList.remove("active"));
            tabContents.forEach((c) => c.classList.remove("active"));
            document.querySelector('[data-tab="generate"]').classList.add("active");
            document.getElementById("tab-generate").classList.add("active");
            showToast("Topic loaded! Choose a mode and generate.");
          });

          trendingResults.appendChild(card);
        });
      }
    } catch (err) {
      if (trendingError) { trendingError.textContent = "Failed to fetch trending topics."; trendingError.style.display = "block"; }
    } finally {
      if (trendingLoading) trendingLoading.style.display = "none";
      trendingBtnEl.disabled = false;
    }
  });

  // ===== Feature #7: Persona System =====
  const personaSaveBtn = document.getElementById("persona-save-btn");
  const personaListEl = document.getElementById("persona-list");
  const personaEmpty = document.getElementById("persona-empty");

  personaSaveBtn?.addEventListener("click", async () => {
    const name = document.getElementById("persona-name").value.trim();
    const description = document.getElementById("persona-desc").value.trim();
    const age = document.getElementById("persona-age").value.trim();
    const interests = document.getElementById("persona-interests").value.trim();
    const quirks = document.getElementById("persona-quirks").value.trim();

    if (!name) { showToast("Persona needs a name."); return; }

    const persona = {
      id: Date.now().toString(),
      name,
      description,
      age,
      interests,
      quirks,
    };

    const { personas = [] } = await chrome.storage.local.get("personas");
    personas.push(persona);
    await chrome.storage.local.set({ personas });

    // Clear form
    document.getElementById("persona-name").value = "";
    document.getElementById("persona-desc").value = "";
    document.getElementById("persona-age").value = "";
    document.getElementById("persona-interests").value = "";
    document.getElementById("persona-quirks").value = "";

    showToast("Persona saved!");
    loadPersonas();
    populatePersonaSelect();
  });

  async function loadPersonas() {
    const { personas = [] } = await chrome.storage.local.get("personas");
    personaListEl.innerHTML = "";

    if (personas.length === 0) {
      personaEmpty.style.display = "block";
      return;
    }

    personaEmpty.style.display = "none";

    personas.forEach((p) => {
      const card = document.createElement("div");
      card.className = "persona-card";

      const info = document.createElement("div");
      info.className = "persona-card-info";
      const nameEl = document.createElement("div");
      nameEl.className = "persona-card-name";
      nameEl.textContent = p.name;
      const detail = document.createElement("div");
      detail.className = "persona-card-detail";
      detail.textContent = [p.age ? "Age " + p.age : "", p.description].filter(Boolean).join(" · ") || "No description";
      info.appendChild(nameEl);
      info.appendChild(detail);

      const delBtn = document.createElement("button");
      delBtn.className = "act-btn";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        const { personas: current = [] } = await chrome.storage.local.get("personas");
        await chrome.storage.local.set({ personas: current.filter((x) => x.id !== p.id) });
        showToast("Deleted.");
        loadPersonas();
        populatePersonaSelect();
      });

      card.appendChild(info);
      card.appendChild(delBtn);
      personaListEl.appendChild(card);
    });
  }

  // ===== Feature #9: History + Stats =====
  // ===== Improvement #10: History entries now include upvotes field =====
  async function logToHistory(text, mode, subreddit, tone) {
    const entry = {
      id: Date.now().toString() + Math.random().toString(36).slice(2, 6),
      text: text.slice(0, 500),
      mode,
      subreddit: subreddit.replace(/^r\//, ""),
      tone: tone || "default",
      date: new Date().toISOString(),
      upvotes: null,
    };

    const { history = [] } = await chrome.storage.local.get("history");
    history.unshift(entry);
    // Cap at 500
    if (history.length > 500) history.length = 500;
    await chrome.storage.local.set({ history });
  }

  // ===== Improvement #8: Better History with search, filter, clear =====
  let historyFilterMode = "all";
  let historySearchText = "";
  let historySearchTimer = null;

  const historySearchInput = document.getElementById("history-search");
  const filterPills = document.querySelectorAll(".filter-pill");

  filterPills.forEach((pill) => {
    pill.addEventListener("click", () => {
      filterPills.forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      historyFilterMode = pill.dataset.filter;
      loadHistory(historyFilterMode, historySearchText);
    });
  });

  historySearchInput?.addEventListener("input", () => {
    clearTimeout(historySearchTimer);
    historySearchTimer = setTimeout(() => {
      historySearchText = historySearchInput.value.trim().toLowerCase();
      loadHistory(historyFilterMode, historySearchText);
    }, 300);
  });

  const historyClearBtn = document.getElementById("history-clear-btn");
  if (historyClearBtn) historyClearBtn.addEventListener("click", async () => {
    if (!confirm("Clear all history? This cannot be undone.")) return;
    await chrome.storage.local.set({ history: [] });
    showToast("History cleared.");
    loadHistory();
  });

  async function loadHistory(filterMode, searchText) {
    filterMode = filterMode || "all";
    searchText = searchText || "";
    const { history = [] } = await chrome.storage.local.get("history");

    // Stats (always show total stats)
    document.getElementById("stat-total").textContent = history.length;
    document.getElementById("stat-titles").textContent = history.filter((h) => h.mode === "titles").length;
    document.getElementById("stat-posts").textContent = history.filter((h) => h.mode === "post").length;
    document.getElementById("stat-comments").textContent = history.filter((h) => h.mode === "comment").length;

    // Top subreddits
    const subCounts = {};
    history.forEach((h) => {
      if (h.subreddit) subCounts[h.subreddit] = (subCounts[h.subreddit] || 0) + 1;
    });
    const topSubs = Object.entries(subCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);

    const statsSubreddits = document.getElementById("stats-subreddits");
    statsSubreddits.innerHTML = "";
    topSubs.forEach(([sub, count]) => {
      const chip = document.createElement("span");
      chip.className = "stats-sub-chip";
      chip.textContent = "r/" + sub + " ";
      const countSpan = document.createElement("span");
      countSpan.className = "chip-count";
      countSpan.textContent = count;
      chip.appendChild(countSpan);
      statsSubreddits.appendChild(chip);
    });

    // Filter history
    let filtered = history;
    if (filterMode !== "all") {
      filtered = filtered.filter((h) => h.mode === filterMode);
    }
    if (searchText) {
      filtered = filtered.filter((h) =>
        h.text.toLowerCase().includes(searchText) ||
        (h.subreddit && h.subreddit.toLowerCase().includes(searchText))
      );
    }

    // History list
    const historyList = document.getElementById("history-list");
    const historyEmpty = document.getElementById("history-empty");
    historyList.innerHTML = "";

    if (filtered.length === 0) {
      historyEmpty.style.display = "block";
      return;
    }

    historyEmpty.style.display = "none";

    filtered.slice(0, 50).forEach((h) => {
      const card = document.createElement("div");
      card.className = "card";

      const meta = document.createElement("div");
      meta.className = "card-meta";
      const badge = document.createElement("span");
      badge.className = "card-badge";
      badge.textContent = h.mode + (h.subreddit ? " · r/" + h.subreddit : "");
      meta.appendChild(badge);

      if (h.status) {
        const statusChip = document.createElement("span");
        statusChip.className = "card-status status-" + h.status;
        statusChip.textContent = h.status === "posted" ? "Posted" :
                                 h.status === "draft"  ? "Draft" :
                                 h.status === "removed" ? "Removed" : h.status;
        meta.appendChild(statusChip);
      }

      const dateEl = document.createElement("span");
      dateEl.className = "card-date";
      dateEl.textContent = new Date(h.date).toLocaleDateString();
      meta.appendChild(dateEl);

      const textEl = document.createElement("div");
      textEl.className = "card-text";
      textEl.textContent = h.text;

      // ===== Improvement #10: Upvote input =====
      const cardActions = document.createElement("div");
      cardActions.className = "card-actions";

      // Phase 5: live score chip (fetched automatically from Reddit)
      if (typeof h.score === "number") {
        const scoreChip = document.createElement("span");
        scoreChip.className = "card-score";
        scoreChip.textContent = h.score + " ↑";
        if (h.lastScoredAt) {
          const mins = Math.max(1, Math.round((Date.now() - h.lastScoredAt) / 60000));
          scoreChip.title = mins < 60
            ? `Updated ${mins}m ago`
            : `Updated ${Math.round(mins/60)}h ago`;
        }
        cardActions.appendChild(scoreChip);
      }

      const upvoteInput = document.createElement("input");
      upvoteInput.type = "number";
      upvoteInput.className = "upvote-input";
      upvoteInput.placeholder = "Upvotes";
      upvoteInput.title = "Manual override";
      if (h.upvotes !== null && h.upvotes !== undefined) upvoteInput.value = h.upvotes;
      upvoteInput.addEventListener("change", async () => {
        const val = upvoteInput.value === "" ? null : parseInt(upvoteInput.value);
        const { history: hist = [] } = await chrome.storage.local.get("history");
        const entry = hist.find((x) => x.id === h.id);
        if (entry) { entry.upvotes = val; await chrome.storage.local.set({ history: hist }); }
        renderPerformance(hist);
      });
      upvoteInput.addEventListener("click", (e) => e.stopPropagation());
      cardActions.appendChild(upvoteInput);

      if (h.permalink) {
        const link = document.createElement("a");
        link.className = "card-link";
        link.href = h.permalink;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "View on Reddit ↗";
        link.addEventListener("click", (e) => e.stopPropagation());
        cardActions.appendChild(link);
      }

      card.appendChild(meta);
      card.appendChild(textEl);
      card.appendChild(cardActions);
      card.addEventListener("click", () => copyToClipboard(h.text));
      historyList.appendChild(card);
    });

    // ===== Improvement #10: Performance section =====
    renderPerformance(history);
  }

  function renderPerformance(history) {
    const perfSection = document.getElementById("performance-section");
    const perfCharts = document.getElementById("performance-charts");
    const withUpvotes = history.filter((h) => h.upvotes !== null && h.upvotes !== undefined);

    if (withUpvotes.length < 2) {
      perfSection.style.display = "none";
      return;
    }

    perfSection.style.display = "block";
    perfCharts.innerHTML = "";

    // Avg upvotes by tone
    const byTone = {};
    withUpvotes.forEach((h) => {
      const t = h.tone || "default";
      if (!byTone[t]) byTone[t] = [];
      byTone[t].push(h.upvotes);
    });

    const toneEntries = Object.entries(byTone).map(([tone, vals]) => ({
      label: tone, avg: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
    })).sort((a, b) => b.avg - a.avg);

    if (toneEntries.length > 0) {
      const maxTone = Math.max(...toneEntries.map((e) => e.avg), 1);
      const toneTitle = document.createElement("div");
      toneTitle.className = "perf-group-title";
      toneTitle.textContent = "Avg upvotes by tone";
      perfCharts.appendChild(toneTitle);
      toneEntries.forEach((e) => {
        perfCharts.appendChild(createPerfBar(e.label, e.avg, maxTone));
      });
    }

    // Avg upvotes by subreddit
    const bySub = {};
    withUpvotes.forEach((h) => {
      if (!h.subreddit) return;
      if (!bySub[h.subreddit]) bySub[h.subreddit] = [];
      bySub[h.subreddit].push(h.upvotes);
    });

    const subEntries = Object.entries(bySub).map(([sub, vals]) => ({
      label: "r/" + sub, avg: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
    })).sort((a, b) => b.avg - a.avg).slice(0, 5);

    if (subEntries.length > 0) {
      const maxSub = Math.max(...subEntries.map((e) => e.avg), 1);
      const subTitle = document.createElement("div");
      subTitle.className = "perf-group-title";
      subTitle.style.marginTop = "8px";
      subTitle.textContent = "Avg upvotes by subreddit";
      perfCharts.appendChild(subTitle);
      subEntries.forEach((e) => {
        perfCharts.appendChild(createPerfBar(e.label, e.avg, maxSub));
      });
    }

    // Best performing mode
    const byMode = {};
    withUpvotes.forEach((h) => {
      if (!byMode[h.mode]) byMode[h.mode] = [];
      byMode[h.mode].push(h.upvotes);
    });
    const modeEntries = Object.entries(byMode).map(([mode, vals]) => ({
      label: mode, avg: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
    })).sort((a, b) => b.avg - a.avg);

    if (modeEntries.length > 0) {
      const maxMode = Math.max(...modeEntries.map((e) => e.avg), 1);
      const modeTitle = document.createElement("div");
      modeTitle.className = "perf-group-title";
      modeTitle.style.marginTop = "8px";
      modeTitle.textContent = "Avg upvotes by mode";
      perfCharts.appendChild(modeTitle);
      modeEntries.forEach((e) => {
        perfCharts.appendChild(createPerfBar(e.label, e.avg, maxMode));
      });
    }
  }

  function createPerfBar(label, value, max) {
    const row = document.createElement("div");
    row.className = "perf-bar-row";
    const lbl = document.createElement("span");
    lbl.className = "perf-bar-label";
    lbl.textContent = label;
    const track = document.createElement("div");
    track.className = "perf-bar-track";
    const fill = document.createElement("div");
    fill.className = "perf-bar-fill";
    fill.style.width = Math.round((value / max) * 100) + "%";
    track.appendChild(fill);
    const val = document.createElement("span");
    val.className = "perf-bar-value";
    val.textContent = value + " avg";
    row.appendChild(lbl);
    row.appendChild(track);
    row.appendChild(val);
    return row;
  }

  // ===== Best Time to Post =====
  const besttimeResults = document.getElementById("besttime-results");
  const besttimeUnknown = document.getElementById("besttime-unknown");

  // Use event delegation as fallback — attaches to document so it always works
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#besttime-btn")) return;
    const sub = trendingSubreddit.value.trim().replace(/^r\//, "").toLowerCase();
    if (!sub) { showToast("Enter a subreddit."); return; }

    const data = PEAK_TIMES[sub];
    besttimeResults.style.display = "none";
    besttimeUnknown.style.display = "none";

    if (!data) {
      besttimeUnknown.style.display = "block";
      return;
    }

    besttimeResults.innerHTML = "";
    besttimeResults.style.display = "flex";

    // Convert EST to local time
    const estOffset = -5; // EST is UTC-5
    const localOffset = -(new Date().getTimezoneOffset() / 60);
    const diff = localOffset - estOffset;

    function estToLocal(hour) {
      return ((hour + diff) % 24 + 24) % 24;
    }

    function formatHour(h) {
      const totalMinutes = Math.round(h * 60);
      const hours = Math.floor(totalMinutes / 60) % 24;
      const minutes = totalMinutes % 60;
      const period = hours >= 12 ? "PM" : "AM";
      const display = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours;
      return display + ":" + String(minutes).padStart(2, "0") + " " + period;
    }

    // Best time card
    const bestCard = document.createElement("div");
    bestCard.className = "besttime-card best";
    const bestHeader = document.createElement("div");
    bestHeader.className = "besttime-card-header";
    bestHeader.textContent = "Best Time to Post";
    const bestTime = document.createElement("div");
    bestTime.className = "besttime-card-time";
    bestTime.textContent = formatHour(estToLocal(data.best[0])) + " - " + formatHour(estToLocal(data.best[1]));
    const bestNote = document.createElement("div");
    bestNote.className = "besttime-card-note";
    bestNote.textContent = data.note;
    // ===== Improvement #12: Remind Me button =====
    const remindBtn = document.createElement("button");
    remindBtn.className = "pill-btn accent";
    remindBtn.style.marginTop = "8px";
    remindBtn.textContent = "Remind Me";
    remindBtn.addEventListener("click", async () => {
      remindBtn.disabled = true;
      remindBtn.textContent = "Setting...";
      try {
        const localBestHour = estToLocal(data.best[0]);
        const result = await chrome.runtime.sendMessage({
          type: "setPostReminder",
          subreddit: sub,
          bestHour: localBestHour,
          label: formatHour(localBestHour) + " - " + formatHour(estToLocal(data.best[1])),
        });
        if (result?.success) {
          const targetDate = new Date(result.targetTime);
          remindBtn.textContent = "Reminder set!";
          showToast("Reminder set for " + targetDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
        } else {
          remindBtn.textContent = "Failed";
        }
      } catch (_) {
        remindBtn.textContent = "Failed";
      }
      setTimeout(() => { remindBtn.textContent = "Remind Me"; remindBtn.disabled = false; }, 3000);
    });

    bestCard.appendChild(bestHeader);
    bestCard.appendChild(bestTime);
    bestCard.appendChild(bestNote);
    bestCard.appendChild(remindBtn);

    // Worst time card
    const worstCard = document.createElement("div");
    worstCard.className = "besttime-card worst";
    const worstHeader = document.createElement("div");
    worstHeader.className = "besttime-card-header";
    worstHeader.textContent = "Worst Time to Post";
    const worstTime = document.createElement("div");
    worstTime.className = "besttime-card-time";
    worstTime.textContent = formatHour(estToLocal(data.worst[0])) + " - " + formatHour(estToLocal(data.worst[1]));
    const worstNote = document.createElement("div");
    worstNote.className = "besttime-card-note";
    worstNote.textContent = "Low activity period — avoid posting here";
    worstCard.appendChild(worstHeader);
    worstCard.appendChild(worstTime);
    worstCard.appendChild(worstNote);

    // Timezone note
    const tzNote = document.createElement("div");
    tzNote.className = "besttime-card-note";
    tzNote.style.marginTop = "8px";
    tzNote.textContent = "Times shown in your local timezone (" + Intl.DateTimeFormat().resolvedOptions().timeZone + ")";

    besttimeResults.appendChild(bestCard);
    besttimeResults.appendChild(worstCard);
    besttimeResults.appendChild(tzNote);
  });

  // ===== Keyboard Shortcuts (enhanced with Improvement #7) =====
  document.addEventListener("keydown", (e) => {
    const tag = e.target.tagName;
    const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target.isContentEditable;

    if (e.key === "Escape") {
      window.close();
      return;
    }

    // ===== Improvement #7: Ctrl+Enter to generate from anywhere =====
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      generateBtn.click();
      return;
    }

    // Enter to generate (only from subreddit or topic fields)
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.target === subredditInput || e.target === topicInput) {
        e.preventDefault();
        generateBtn.click();
        return;
      }
    }

    // ===== Improvement #7: Number keys 1-3 to copy results (when not in input) =====
    if (!isEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "1" || e.key === "2" || e.key === "3") {
        const idx = parseInt(e.key) - 1;
        const resultTexts = resultsList.querySelectorAll(".result-text");
        if (resultTexts[idx]) {
          e.preventDefault();
          copyToClipboard(resultTexts[idx].textContent);
          return;
        }
      }
    }

    if (!e.ctrlKey && !e.metaKey) return;

    // Ctrl+Shift+C = copy first result
    if (e.shiftKey && (e.key === "c" || e.key === "C")) {
      e.preventDefault();
      const firstResult = resultsList.querySelector(".result-text");
      if (firstResult) {
        copyToClipboard(firstResult.textContent);
      } else {
        showToast("No results to copy.");
      }
      return;
    }

    if (e.key === "g" || e.key === "G") {
      e.preventDefault();
      if (!isEditable) generateBtn.click();
      return;
    }

    if (e.key === "r" || e.key === "R") {
      if (!isEditable) {
        e.preventDefault();
        readPageBtn.click();
      }
      return;
    }

    // Ctrl+1/2/3 to switch modes (blocked in fullpost mode)
    if (isFullPostMode) return;
    if (e.key === "1") {
      e.preventDefault();
      modeBtns.forEach((b) => b.classList.remove("active"));
      document.querySelector('[data-mode="titles"]').classList.add("active");
      currentMode = "titles";
      updateQuickReactionsVisibility();
    }
    if (e.key === "2") {
      e.preventDefault();
      modeBtns.forEach((b) => b.classList.remove("active"));
      document.querySelector('[data-mode="post"]').classList.add("active");
      currentMode = "post";
      updateQuickReactionsVisibility();
    }
    if (e.key === "3") {
      e.preventDefault();
      modeBtns.forEach((b) => b.classList.remove("active"));
      document.querySelector('[data-mode="comment"]').classList.add("active");
      currentMode = "comment";
      updateQuickReactionsVisibility();
    }
  });

  // ===== Error Helpers =====
  function showError(msg) {
    errorEl.textContent = msg;
    errorEl.style.display = "block";
  }

  function hideError() {
    errorEl.style.display = "none";
  }

  // ===== Toast =====
  let toastTimer;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2000);
  }
});
