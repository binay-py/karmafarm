// Reddit DOM scraper — injected on-demand via chrome.scripting.executeScript
(() => {
  const url = window.location.href;
  const pathParts = window.location.pathname.split("/").filter(Boolean);

  // ===== Submit-button watcher (Track B detection hook) =====
  //
  // Goal: detect when the user clicks Reddit's OWN reply/submit button
  // AFTER our extension filled the compose box. The popup currently
  // fires `memoryMarkFilled` on inject success (FILL); we need a second
  // signal — `redditSubmitClicked` — when the user actually presses
  // Reply/Post (SUBMIT). The background handler stamps `submittedAt`.
  //
  // Approach: a single persistent page-level watcher (idempotent via a
  // window sentinel). It tracks the most-recent value-change in any
  // compose textarea / contenteditable; when a click on a submit button
  // happens within 30s of a fill, it dispatches the message. This avoids
  // any need to signal from popup.js — works purely from page state.
  //
  // Why a delegated capture-phase click listener vs per-button bind:
  // Reddit's compose UI mounts/unmounts buttons constantly (shreddit
  // composer, faceplate-form). A single document-level listener catches
  // every variant without us re-attaching on every DOM mutation. We
  // also expose attachSubmitDetector() for proactive use; it stamps
  // `data-kf-submit-watch="1"` so future scans skip already-tagged buttons.
  installKfSubmitWatcher();

  function installKfSubmitWatcher() {
    if (typeof window === "undefined") return;
    if (window.__kfSubmitWatcher && window.__kfSubmitWatcher.installed) {
      // Already installed in this page lifetime — refresh the lastFillAt
      // snapshot opportunistically by leaving the existing watcher alone.
      return window.__kfSubmitWatcher;
    }

    const state = {
      installed: true,
      // Timestamp of the most recent text input into any composer-like
      // field. Used to correlate a submit click with a "recent fill".
      lastFillAt: 0,
      // The textarea / contenteditable element we last saw input on,
      // plus its enclosing form, so the MutationObserver fallback can
      // tell whether the compose surface disappeared after a fill.
      lastFilledEl: null,
      lastFilledForm: null,
      // Window during which a submit click counts as related to a fill.
      // 30s covers "type-then-immediately-click" and "edit-pause-click".
      FILL_WINDOW_MS: 30_000,
      // Window for implicit-submit fallback: if the compose form
      // disappears or empties within this window after a fill, count it.
      IMPLICIT_WINDOW_MS: 5_000,
      // Once we've fired for a given fill event, lock until a NEW fill
      // happens, so a single fill can't produce multiple confirmations.
      lastFiredAt: 0,
    };

    // Selectors used both by attachSubmitDetector and the click-delegator
    // to recognize Reddit's reply/post button across UI variants.
    const SUBMIT_SELECTORS = [
      'button[slot="submit-button"]',
      'shreddit-composer button[type="submit"]',
      'faceplate-form button[type="submit"]',
      'button.save', // old.reddit
    ];

    function isSubmitButton(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName !== "BUTTON" && el.getAttribute("role") !== "button") return false;
      for (const sel of SUBMIT_SELECTORS) {
        try { if (el.matches(sel)) return true; } catch (_) {}
      }
      // Text-content fallback: a button whose visible label is one of
      // Reddit's submit verbs. Cheap because we only run this when a
      // click already fired and the selectors above missed.
      const txt = (el.textContent || "").trim();
      if (/^(reply|post|comment|save)$/i.test(txt)) return true;
      return false;
    }

    function deriveThreadIdFromUrl() {
      try {
        const m = window.location.href.match(/\/r\/[^/]+\/comments\/([a-z0-9]+)/i);
        if (m) return "t3_" + m[1];
      } catch (_) {}
      return null;
    }

    function fireSubmit(reason) {
      const now = Date.now();
      // Debounce: don't fire more than once per fill cycle.
      if (state.lastFiredAt && now - state.lastFiredAt < 2_000) return;
      // Correlation gate: must have a recent fill.
      if (!state.lastFillAt || now - state.lastFillAt > state.FILL_WINDOW_MS) return;
      state.lastFiredAt = now;
      const threadId = deriveThreadIdFromUrl();
      try {
        chrome.runtime.sendMessage({
          type: "redditSubmitClicked",
          threadId,
          url: window.location.href,
          reason: reason || "click",
        }).catch?.(() => {});
      } catch (_) { /* extension context invalidated */ }
    }

    // ----- Input tracking -----
    //
    // We listen for ANY input/beforeinput on the page in capture phase.
    // The composer is variously a <textarea>, an <input>, or a
    // contenteditable <div data-lexical-editor>. We don't try to
    // distinguish — any input on the page within a likely-compose context
    // bumps lastFillAt. The 30s window is short enough that random
    // typing far from a submit click won't trigger a false positive.
    function isComposeLike(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (tag === "TEXTAREA") return true;
      if (tag === "INPUT") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "text" || t === "search" || t === "") return true;
        return false;
      }
      if (el.getAttribute("contenteditable") === "true") return true;
      if (el.getAttribute("role") === "textbox") return true;
      return false;
    }

    function handleInput(ev) {
      const t = ev.target;
      if (!isComposeLike(t)) return;
      state.lastFillAt = Date.now();
      state.lastFilledEl = t;
      state.lastFilledForm =
        t.closest?.("form, shreddit-composer, faceplate-form") || null;
      // Lazily arm the implicit-submit observer when we see a fill.
      scheduleImplicitSubmitCheck();
    }

    // ----- Click delegation -----
    function handleClick(ev) {
      // Use composedPath so we catch clicks that originated inside open
      // shadow DOM (shreddit composer). event.target alone may be a host.
      const path = (ev.composedPath && ev.composedPath()) || [];
      for (const node of path) {
        if (isSubmitButton(node)) {
          fireSubmit("click");
          return;
        }
      }
      // Fallback: walk DOM ancestors from event.target.
      let cur = ev.target;
      for (let i = 0; cur && i < 5; i++) {
        if (isSubmitButton(cur)) { fireSubmit("click"); return; }
        cur = cur.parentElement;
      }
    }

    // ----- Implicit-submit fallback (MutationObserver) -----
    //
    // Some Reddit composers swallow the click handler or submit via a
    // non-button path (Enter-to-send, hotkey, optimistic UI). If within
    // 5s of a fill the compose surface vanishes OR the textarea empties
    // AND its enclosing form unmounts, treat that as a submit.
    let implicitTimer = 0;
    function scheduleImplicitSubmitCheck() {
      if (implicitTimer) clearTimeout(implicitTimer);
      const filledEl = state.lastFilledEl;
      const filledForm = state.lastFilledForm;
      if (!filledEl) return;
      implicitTimer = setTimeout(() => {
        try {
          const elGone = !filledEl.isConnected;
          const formGone = filledForm ? !filledForm.isConnected : false;
          let emptied = false;
          if (!elGone) {
            const v = ("value" in filledEl ? filledEl.value : filledEl.textContent || "");
            emptied = !v || !String(v).trim();
          }
          if ((elGone && formGone) || (emptied && formGone)) {
            fireSubmit("implicit");
          }
        } catch (_) { /* noop */ }
      }, state.IMPLICIT_WINDOW_MS);
    }

    // Install listeners (capture phase so we see events before page
    // handlers stopPropagation them — Reddit's composer does this).
    document.addEventListener("input", handleInput, true);
    document.addEventListener("beforeinput", handleInput, true);
    document.addEventListener("click", handleClick, true);

    // Expose a helper for callers that know the threadId up-front. Walks
    // the DOM, finds the most likely submit button, tags it, and does
    // nothing else (the click delegator above still does the real work).
    // Kept on window so future tracks can call it via executeScript.
    window.__kfAttachSubmitDetector = function attachSubmitDetector(_threadId) {
      try {
        let found = null;
        for (const sel of SUBMIT_SELECTORS) {
          const el = document.querySelector(sel);
          if (el) { found = el; break; }
        }
        if (!found) {
          // Last-resort text walk.
          const btns = document.querySelectorAll("button");
          for (const b of btns) {
            const txt = (b.textContent || "").trim();
            if (/^(reply|post|comment|save)$/i.test(txt)) { found = b; break; }
          }
        }
        if (found && !found.getAttribute("data-kf-submit-watch")) {
          found.setAttribute("data-kf-submit-watch", "1");
        }
        return !!found;
      } catch (_) { return false; }
    };

    window.__kfSubmitWatcher = state;
    return state;
  }
  // ===== end submit-button watcher =====

  // ===== Rich text extractor (preserves code, links, lists, structure) =====
  function extractRichText(el) {
    if (!el) return "";
    const parts = [];
    el.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.textContent);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName.toLowerCase();

      if (tag === "pre" || tag === "code") {
        const code = node.textContent.trim();
        if (node.closest("pre") && tag === "code") return; // avoid double
        parts.push("\n```\n" + code + "\n```\n");
      } else if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const linkText = node.textContent.trim();
        if (href && linkText) parts.push("[" + linkText + "](" + href + ")");
        else parts.push(linkText);
      } else if (tag === "blockquote") {
        const bqText = extractRichText(node).trim().split("\n").map((l) => "> " + l).join("\n");
        parts.push("\n" + bqText + "\n");
      } else if (tag === "ul" || tag === "ol") {
        node.querySelectorAll("li").forEach((li, i) => {
          const prefix = tag === "ol" ? (i + 1) + ". " : "- ";
          parts.push("\n" + prefix + li.textContent.trim());
        });
        parts.push("\n");
      } else if (tag === "p") {
        parts.push("\n" + extractRichText(node) + "\n");
      } else if (tag === "strong" || tag === "b") {
        parts.push("**" + node.textContent.trim() + "**");
      } else if (tag === "em" || tag === "i") {
        parts.push("*" + node.textContent.trim() + "*");
      } else if (tag === "br") {
        parts.push("\n");
      } else {
        parts.push(extractRichText(node));
      }
    });
    return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
  }

  // ===== Extract subreddit =====
  let subreddit = "";
  const subIdx = pathParts.indexOf("r");
  if (subIdx !== -1 && pathParts[subIdx + 1]) {
    subreddit = pathParts[subIdx + 1];
  }

  // ===== Detect page type =====
  const isOldReddit = url.includes("old.reddit.com");
  const isShReddit = url.includes("sh.reddit.com");
  const isSubmitPage = pathParts.includes("submit") || url.includes("/submit");

  // Bare subreddit landing: /r/<sub>/ or /r/<sub>/hot|new|top|rising/...
  // (no /comments/, no /submit/). Treated as a "create new post" context
  // so the popup shows the same fullpost UI as on /submit/ — the only
  // difference is Post Now opens /submit/ in a new tab vs filling in place.
  const FEED_SORTS = new Set(["hot", "new", "top", "rising", "controversial", "best"]);
  const tailAfterSub = subIdx !== -1 ? pathParts.slice(subIdx + 2) : [];
  const isSubredditLanding =
    !!subreddit &&
    !isSubmitPage &&
    !pathParts.includes("comments") &&
    (tailAfterSub.length === 0 || (tailAfterSub.length === 1 && FEED_SORTS.has(tailAfterSub[0])));

  // ===== Submit/Create page — return early with minimal data =====
  if (isSubmitPage) {
    // Scrape available flairs (Reddit DOM varies across versions)
    const availableFlairs = [];
    const flairSelectors = [
      // New Reddit flair buttons/chips
      "faceplate-tracker[noun='flair'] button",
      "faceplate-tracker[noun='post_flair'] button",
      "[data-testid='post-flair-button']",
      // Flair picker dropdown items
      ".flair-selector li a",
      "[role='option'][data-flair]",
      // shreddit flair elements
      "shreddit-post-flair-picker button[slot='flair']",
      "shreddit-flair-picker [role='option']",
      // Old Reddit flair options
      ".flairselector li a[title]",
      ".flairoptionpane a.flairselectbtn",
      // Generic flair list items
      "[class*='flair'] [role='option']",
      "[class*='Flair'] button",
    ];
    for (const sel of flairSelectors) {
      try {
        const els = document.querySelectorAll(sel);
        els.forEach((el) => {
          const text = el.getAttribute("title") || el.getAttribute("data-flair") || el.textContent?.trim() || "";
          if (text && text.length < 100 && !availableFlairs.includes(text)) {
            availableFlairs.push(text);
          }
        });
      } catch (_) {}
      if (availableFlairs.length > 0) break;
    }

    return {
      subreddit,
      postTitle: "",
      postBody: "",
      focusedComment: null,
      isCommentPermalink: false,
      isSubmitPage: true,
      isSubredditLanding: false,
      topicContext: subreddit ? "r/" + subreddit : "",
      allComments: [],
      opUsername: "",
      loggedInUser: "",
      availableFlairs,
    };
  }

  // ===== Bare subreddit landing — same shape as submit page, just
  //       without scraping an incidental post title from the feed. The
  //       popup will treat this identically to /submit/. =====
  if (isSubredditLanding) {
    return {
      subreddit,
      postTitle: "",
      postBody: "",
      focusedComment: null,
      isCommentPermalink: false,
      isSubmitPage: false,
      isSubredditLanding: true,
      topicContext: subreddit ? "r/" + subreddit : "",
      allComments: [],
      opUsername: "",
      loggedInUser: "",
      availableFlairs: [],
    };
  }

  // ===== Extract OP (post author) username =====
  let opUsername = "";
  if (isOldReddit) {
    const opEl = document.querySelector(".top-matter .author");
    if (opEl) opUsername = opEl.textContent.trim();
  } else {
    const shredditPost = document.querySelector("shreddit-post");
    if (shredditPost) {
      opUsername = shredditPost.getAttribute("author") || "";
    }
    if (!opUsername) {
      const authorEl = document.querySelector("[data-testid='post_author_link']");
      if (authorEl) opUsername = authorEl.textContent.replace(/^u\//, "").trim();
    }
  }

  // ===== Extract post title =====
  let postTitle = "";
  if (isOldReddit) {
    const el = document.querySelector("a.title.may-blank");
    if (el) postTitle = el.textContent.trim();
  } else {
    // new reddit + sh.reddit
    const el =
      document.querySelector("shreddit-post") ||
      document.querySelector("[data-testid='post-container']");
    if (el) {
      postTitle =
        el.getAttribute("post-title") ||
        el.querySelector("h1")?.textContent?.trim() ||
        "";
    }
    if (!postTitle) {
      const h1 = document.querySelector("h1");
      if (h1) postTitle = h1.textContent.trim();
    }
  }

  // ===== Extract post body =====
  let postBody = "";
  if (isOldReddit) {
    const el = document.querySelector(".usertext-body .md");
    if (el) postBody = extractRichText(el);
  } else {
    const el =
      document.querySelector('[slot="text-body"]') ||
      document.querySelector("[data-testid='post-rtjson-content']") ||
      document.querySelector(".RichTextJSON-root");
    if (el) postBody = extractRichText(el);
  }

  // ===== Detect comment permalink =====
  // URL pattern: /comments/postId/slug/commentId/
  const commentsIdx = pathParts.indexOf("comments");
  const isCommentPermalink =
    commentsIdx !== -1 && pathParts.length > commentsIdx + 3;

  // ===== Shadow DOM helper =====
  function queryShadow(el, selector) {
    const direct = el.querySelector(selector);
    if (direct) return direct;
    if (el.shadowRoot) {
      const shadow = el.shadowRoot.querySelector(selector);
      if (shadow) return shadow;
    }
    // Try only direct children and known web component children with shadow roots (limit depth)
    const candidates = el.querySelectorAll("shreddit-comment, shreddit-post, shreddit-composer, faceplate-form, faceplate-tracker");
    for (const child of candidates) {
      if (child.shadowRoot) {
        const found = child.shadowRoot.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  // ===== Comment body extractor (with shadow DOM fallback) =====
  function getCommentBody(el) {
    return el.querySelector('[slot="comment"]') ||
      el.querySelector("[data-testid='comment'] .md") ||
      el.querySelector(".md") ||
      el.querySelector("p") ||
      queryShadow(el, '[slot="comment"]') ||
      queryShadow(el, ".md") ||
      queryShadow(el, "p");
  }

  // ===== Extract focused comment (if on comment permalink) =====
  let focusedComment = "";
  if (isCommentPermalink) {
    if (isOldReddit) {
      const entry = document.querySelector(".sitetable.nestedlisting > .comment .usertext-body .md");
      if (entry) focusedComment = extractRichText(entry);
    } else {
      const commentId = pathParts[commentsIdx + 3];
      const targeted =
        document.querySelector(`shreddit-comment[thingid="t1_${commentId}"]`) ||
        document.querySelector(`shreddit-comment[thing-id="t1_${commentId}"]`) ||
        document.querySelector(`[data-comment-id="${commentId}"]`) ||
        document.querySelector(`#t1_${commentId}`);
      if (targeted) {
        const bodyEl = getCommentBody(targeted);
        if (bodyEl) focusedComment = extractRichText(bodyEl);
      }
      if (!focusedComment) {
        const first =
          document.querySelector("shreddit-comment [slot='comment']") ||
          document.querySelector("[data-testid='comment'] .md") ||
          document.querySelector("[data-comment-id] .md");
        if (first) focusedComment = extractRichText(first);
      }
    }
  }

  // ===== Helper: extract parent comment chain =====
  function getParentChain(el, isOld) {
    const chain = [];
    let current = el;
    // Walk up the DOM to find parent comments (max 3 levels)
    for (let i = 0; i < 3; i++) {
      let parentComment = null;
      if (isOld) {
        // Old reddit: .comment > .child > .comment (go up to grandparent .comment)
        const parentChild = current.parentElement?.closest(".child");
        if (parentChild) parentComment = parentChild.parentElement?.closest(".comment");
      } else {
        // New reddit: shreddit-comment elements are nested
        parentComment = current.parentElement?.closest("shreddit-comment");
        // Fallback: use parentid / parent-id attribute to find parent
        if (!parentComment || parentComment === current) {
          const parentId = current.getAttribute("parentid") || current.getAttribute("parent-id");
          if (parentId) {
            parentComment = document.querySelector(`shreddit-comment[thingid="${parentId}"]`) ||
              document.querySelector(`shreddit-comment[thing-id="${parentId}"]`) ||
              document.querySelector(`[data-comment-id="${parentId.replace('t1_', '')}"]`);
          }
        }
      }
      if (!parentComment || parentComment === current) break;
      current = parentComment;

      let pAuthor, pBodyEl;
      if (isOld) {
        pAuthor = parentComment.querySelector(".author")?.textContent?.trim() || "unknown";
        pBodyEl = parentComment.querySelector(".usertext-body .md");
      } else {
        pAuthor = parentComment.getAttribute("author") ||
          parentComment.querySelector("[slot='authorName']")?.textContent?.trim() || "unknown";
        pBodyEl = getCommentBody(parentComment);
      }
      const pBody = pBodyEl ? extractRichText(pBodyEl) : "";
      if (pBody) {
        const pIsOP = pAuthor === opUsername;
        chain.unshift({ author: pAuthor, text: pBody, isOP: pIsOP });
      }
    }
    return chain;
  }

  // ===== All visible comments (with author + rich text + thread context + score) =====
  const allComments = [];
  const seenTexts = new Set(); // deduplicate

  /**
   * Pull an upvote score off a Reddit comment element. Reddit shows the
   * score in different elements across old/new/shreddit; we try the most
   * common ones, fall back to 0 when nothing matches (still works — top
   * comments just default to DOM order).
   */
  function extractCommentScore(el, isOld) {
    let raw = "";
    if (isOld) {
      raw = el.querySelector(".score.unvoted")?.getAttribute("title") ||
            el.querySelector(".score")?.textContent || "";
    } else {
      raw = el.getAttribute("score") ||
            el.querySelector("shreddit-comment-action-row")?.getAttribute("score") ||
            el.querySelector("[data-testid='comment-score']")?.textContent ||
            el.querySelector("faceplate-number")?.getAttribute("number") ||
            el.querySelector("faceplate-number")?.textContent || "";
    }
    raw = (raw || "").trim().toLowerCase().replace(/[,]/g, "");
    if (!raw) return 0;
    // Handle Reddit's compact form: "1.2k", "5.3m", etc.
    const m = raw.match(/^(-?\d+(?:\.\d+)?)\s*([km])?$/);
    if (!m) return parseInt(raw, 10) || 0;
    const n = parseFloat(m[1]);
    const mult = m[2] === "k" ? 1000 : m[2] === "m" ? 1_000_000 : 1;
    return Math.round(n * mult);
  }

  if (isOldReddit) {
    document
      .querySelectorAll(".comment")
      .forEach((el) => {
        if (allComments.length >= 80) return;
        const author = el.querySelector(".author")?.textContent?.trim() || "unknown";
        const bodyEl = el.querySelector(".usertext-body .md");
        const body = bodyEl ? extractRichText(bodyEl) : "";
        const plainPreview = bodyEl?.textContent?.trim() || "";
        if (body && !seenTexts.has(plainPreview)) {
          seenTexts.add(plainPreview);
          const hasCode = !!bodyEl?.querySelector("pre, code");
          const hasLinks = !!bodyEl?.querySelector("a");
          const hasQuote = !!bodyEl?.querySelector("blockquote");
          const hasList = !!bodyEl?.querySelector("ul, ol");
          const parentChain = getParentChain(el, true);
          const score = extractCommentScore(el, true);
          allComments.push({ author, text: body, isOP: author === opUsername, index: allComments.length, depth: 0, parentId: null, id: el.id || "", score, hasCode, hasLinks, hasQuote, hasList, parentChain });
        }
      });
  } else {
    // New approach: walk top-level comments, then recurse into nested
    // children with depth tracking. The old "filter nested-inside-other"
    // logic was DROPPING legitimate nested replies because shreddit-comment
    // elements DO nest inside their parents — that's how the tree is laid
    // out. Tracking depth + parentId fixes that and matches what the
    // popup needs to render threaded comments.
    // Top-level selector stays permissive — historical edge cases where
    // legitimate comments only match the looser patterns. Recursion uses a
    // stricter selector below to avoid picking up the inner DOM decorations
    // (vote containers, action rows, tracking spans) that share the parent
    // comment's t1_<id> attribute and would otherwise get ingested as ghost
    // replies with author="unknown" and a partial body.
    const COMMENT_SELECTOR = "shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]";
    const CHILD_COMMENT_SELECTOR = "shreddit-comment, [data-testid='comment']";
    const allRawEls = [...document.querySelectorAll(COMMENT_SELECTOR)];
    // Top-level = comment elements NOT nested inside another comment element.
    const topLevelEls = allRawEls.filter((el) => {
      for (const other of allRawEls) {
        if (other !== el && other.contains(el)) return false;
      }
      return true;
    });

    function commentIdOf(el) {
      return el.getAttribute("thingid") ||
        el.getAttribute("thing-id") ||
        el.getAttribute("data-comment-id") ||
        el.id || "";
    }

    function collectComment(el, depth, parentId) {
      if (allComments.length >= 120) return;
      const author =
        el.getAttribute("author") ||
        el.querySelector("[slot='authorName']")?.textContent?.trim() ||
        el.querySelector("a[href*='/user/']")?.textContent?.replace(/^u\//, "").trim() ||
        "unknown";
      const bodyEl = getCommentBody(el);
      const body = bodyEl ? extractRichText(bodyEl) : "";
      const plainPreview = bodyEl?.textContent?.trim() || "";
      const id = commentIdOf(el);
      // Reject candidates that look like Reddit DOM decorations rather than
      // real comments: no author resolved AND no comment id. Real comments
      // always have at least one. This catches inner [id^='t1_'] tracking
      // divs / vote containers that slip through the recursion when the
      // selector is permissive enough to ingest them.
      const looksReal = author !== "unknown" || !!id;
      if (looksReal && body && !seenTexts.has(plainPreview)) {
        seenTexts.add(plainPreview);
        const hasCode = !!bodyEl?.querySelector("pre, code");
        const hasLinks = !!bodyEl?.querySelector("a");
        const hasQuote = !!bodyEl?.querySelector("blockquote");
        const hasList = !!bodyEl?.querySelector("ul, ol");
        const parentChain = getParentChain(el, false);
        const score = extractCommentScore(el, false);
        allComments.push({
          author,
          text: body,
          isOP: author === opUsername,
          index: allComments.length,
          depth,
          parentId,
          id,
          score,
          hasCode, hasLinks, hasQuote, hasList,
          parentChain,
        });
      }
      // Recurse into nested children — only the immediate descendants
      // that are themselves comment elements. Strict selector here (no
      // loose [id^='t1_'] / [data-comment-id]) so we don't ingest inner
      // DOM that happens to carry a t1_<id>-shaped attribute.
      const childCommentEls = [...el.querySelectorAll(CHILD_COMMENT_SELECTOR)].filter((c) => {
        // Only direct comment-descendants (skip those nested further down).
        const parent = c.parentElement?.closest(CHILD_COMMENT_SELECTOR);
        return parent === el;
      });
      for (const child of childCommentEls) {
        collectComment(child, depth + 1, id);
      }
    }

    for (const el of topLevelEls) {
      if (allComments.length >= 120) break;
      collectComment(el, 0, null);
    }
  }

  // "Viral" comments = top by score. Falls back to DOM order when scores
  // are missing (all zero). We pick 10 so the LLM gets a broader spread
  // of community reactions — the strongest signal for "what's hitting".
  const topComments = [...allComments]
    .sort((a, b) => (b.score || 0) - (a.score || 0) || a.index - b.index)
    .slice(0, 10)
    .map((c) => ({ text: c.text, score: c.score || 0, author: c.author, isOP: c.isOP }));

  // ===== Build topicContext string =====
  //
  // Goal: give the LLM enough context to write something that actually
  // *fits* the community. Increased budgets vs v1:
  //   · post body: 1.5k → 3k chars
  //   · top comments: 5 → 10, each 200 → 400 chars
  //   · comments sorted by upvote score (viral signal), not DOM order
  //
  // We label each top comment with its score so the LLM can weight them
  // ("the 1.2k-upvote take" vs "a 5-upvote reply") when matching tone.
  let topicContext = "";

  if (postTitle) {
    topicContext += "Post: " + postTitle + "\n";
  }
  if (postBody) {
    const trimmed = postBody.length > 3000 ? postBody.slice(0, 3000) + "..." : postBody;
    topicContext += "Body: " + trimmed + "\n";
  }
  if (focusedComment) {
    topicContext += "\n[REPLY TO THIS COMMENT]: " + focusedComment + "\n";
  }
  if (topComments.length > 0 && !focusedComment) {
    topicContext += "\nTop comments (sorted by upvotes — these are what's resonating):\n";
    topComments.forEach((c, i) => {
      const trimmed = c.text.length > 400 ? c.text.slice(0, 400) + "..." : c.text;
      const scoreTag = c.score > 0 ? ` [${c.score} upvotes]` : "";
      const opTag = c.isOP ? " [OP]" : "";
      topicContext += (i + 1) + ". u/" + c.author + scoreTag + opTag + ": " + trimmed + "\n";
    });
  }

  // ===== Extract logged-in username =====
  let loggedInUser = "";
  if (isOldReddit) {
    const userEl = document.querySelector(".user a");
    if (userEl) loggedInUser = userEl.textContent.trim();
  } else {
    // New Reddit: shreddit-app stores user info in various attributes
    const shredditApp = document.querySelector("shreddit-app");
    if (shredditApp) {
      // Try multiple attribute names Reddit has used
      loggedInUser = shredditApp.getAttribute("user") ||
        shredditApp.getAttribute("current-user") ||
        shredditApp.getAttribute("user-name") ||
        shredditApp.getAttribute("username") || "";
      // Also try reading all attributes for one containing the username pattern
      if (!loggedInUser) {
        for (const attr of shredditApp.attributes) {
          if (attr.name.includes("user") && attr.value && !attr.value.includes(" ") &&
              attr.value.length > 2 && attr.value.length < 30 && attr.value !== "true" && attr.value !== "false") {
            loggedInUser = attr.value;
            break;
          }
        }
      }
    }
    // Fallback: look for the user profile/avatar link in the header/nav
    if (!loggedInUser) {
      const selectors = [
        "#user-drawer-content a[href*='/user/']",
        "[data-testid='user-drawer-button']",
        "header a[href*='/user/']",
        "nav a[href*='/user/']",
        "faceplate-tracker[source='profile'] a[href*='/user/']",
        "a[data-click-id='user'] span",
        "#email-collection-tooltip-id",
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          // Try href first
          const href = el.getAttribute("href") || "";
          const hrefMatch = href.match(/\/user\/([A-Za-z0-9_-]+)/);
          if (hrefMatch && hrefMatch[1] !== "me") {
            loggedInUser = hrefMatch[1];
            break;
          }
          // Try text content
          const txt = el.textContent?.replace(/^u\//, "").trim() || "";
          if (txt && txt.length > 1 && txt.length < 30 && !txt.includes(" ")) {
            loggedInUser = txt;
            break;
          }
        }
      }
    }
    // Fallback: check Reddit's embedded JSON config
    if (!loggedInUser) {
      try {
        const scripts = document.querySelectorAll("script[id='data']");
        for (const s of scripts) {
          const data = JSON.parse(s.textContent);
          if (data?.user?.session?.unsafeLoggedOut === false && data?.user?.session?.user?.username) {
            loggedInUser = data.user.session.user.username;
            break;
          }
        }
      } catch (_) {}
    }
    // Fallback: meta tag
    if (!loggedInUser) {
      const meta = document.querySelector("meta[name='username']");
      if (meta) loggedInUser = meta.getAttribute("content") || "";
    }
  }

  // Thread identifier — Reddit's `t3_<id>` fullname for the focal post.
  // Derived from the URL slug; falls back to null when we're not on a
  // post page (subreddit listings, search, profile, etc.). Memory layer
  // uses this to key per-thread continuity records.
  let threadId = null;
  try {
    const m = window.location.href.match(/\/r\/[^/]+\/comments\/([a-z0-9]+)/i);
    if (m) threadId = "t3_" + m[1];
  } catch (_) {}

  return {
    subreddit,
    postTitle,
    postBody: postBody.slice(0, 1500),
    focusedComment,
    isCommentPermalink,
    isSubmitPage: false,
    isSubredditLanding: false,
    topicContext: topicContext.trim(),
    allComments,
    opUsername,
    loggedInUser,
    threadId,
    threadPost: threadId
      ? {
          title: postTitle || "",
          url: window.location.href,
          sub: subreddit || "",
          author: opUsername || ""
        }
      : null,
  };
})();
