// KarmaFarm — Reddit-page triggers (persistent content script)
// Injects "Post via KarmaFarm" buttons into Reddit's submit/post/reply UIs.
// On click: stash intent in chrome.storage.session, ask background to open the popup.
(function () {
  if (window.__kfTriggersLoaded) return;
  window.__kfTriggersLoaded = true;

  const KF_ATTR = "data-kf-trigger";
  const STYLE_ID = "kf-trigger-styles";

  // ---------- styles ----------
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .kf-trigger {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 8px 16px;
        background: linear-gradient(135deg, #ff4500, #ff6b35);
        color: #fff !important;
        border: none;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 700;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(255,69,0,0.3);
        transition: transform 0.15s, box-shadow 0.15s, opacity 0.15s;
        line-height: 1;
        margin: 0 8px;
        vertical-align: middle;
      }
      .kf-trigger:hover {
        transform: translateY(-1px);
        box-shadow: 0 4px 14px rgba(255,69,0,0.42);
      }
      .kf-trigger:active { transform: translateY(0); opacity: 0.92; }
      .kf-trigger:disabled { opacity: 0.6; cursor: progress; }
      .kf-trigger-logo {
        display: inline-block;
        font-size: 14px;
        line-height: 1;
      }
      .kf-trigger-floating {
        position: fixed;
        bottom: 24px;
        right: 24px;
        z-index: 2147483000;
      }

      /* Split-button: main + chevron */
      .kf-split {
        display: inline-flex;
        align-items: stretch;
        margin: 0;
        vertical-align: middle;
      }
      .kf-split .kf-trigger {
        margin: 0;
        border-radius: 999px 0 0 999px;
        padding-right: 12px;
      }
      .kf-split .kf-chevron {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0 10px;
        margin: 0;
        background: linear-gradient(135deg, #ff4500, #ff6b35);
        color: #fff;
        border: none;
        border-left: 1px solid rgba(255,255,255,0.25);
        border-radius: 0 999px 999px 0;
        cursor: pointer;
        font-size: 11px;
        font-weight: 800;
        box-shadow: 0 2px 8px rgba(255,69,0,0.3);
        transition: filter 0.15s;
      }
      .kf-split .kf-chevron:hover { filter: brightness(1.08); }

      /* Slim variant for inline placement next to Reddit's own buttons */
      .kf-split.kf-inline .kf-trigger,
      .kf-trigger.kf-inline {
        padding: 7px 12px;
        font-size: 12px;
        margin: 0;
      }
      .kf-split.kf-inline .kf-chevron {
        padding: 0 8px;
        font-size: 10px;
      }

      .kf-menu {
        position: absolute;
        background: #ffffff;
        color: #0f172a;
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0,0,0,0.18), 0 2px 6px rgba(0,0,0,0.08);
        padding: 6px;
        z-index: 2147483600;
        min-width: 220px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      }
      .kf-menu-item {
        display: block;
        width: 100%;
        padding: 9px 12px;
        font-size: 13px;
        font-weight: 600;
        text-align: left;
        border: none;
        background: transparent;
        color: inherit;
        border-radius: 6px;
        cursor: pointer;
      }
      .kf-menu-item:hover { background: rgba(255,69,0,0.08); color: #ff4500; }
      .kf-menu-item-sub {
        display: block;
        font-size: 10.5px;
        font-weight: 500;
        color: #64748b;
        margin-top: 2px;
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- logged-in user detection ----------
  function detectLoggedInUser() {
    // New reddit / shreddit
    const drawer = document.querySelector("shreddit-app, shreddit-async-loader, shreddit-user-drawer");
    const userAttr = drawer?.getAttribute?.("user") || drawer?.getAttribute?.("username");
    if (userAttr) return userAttr;

    const facepalmTracker = document.querySelector('faceplate-tracker[noun="logged_in_user"]');
    const trackedUser = facepalmTracker?.getAttribute?.("user");
    if (trackedUser) return trackedUser;

    // Profile chip / avatar with the logged-in username
    const profileLink = document.querySelector("a[href^='/user/'][aria-label*='Open user menu' i]");
    if (profileLink) {
      const href = profileLink.getAttribute("href") || "";
      const m = href.match(/\/user\/([^/?#]+)/);
      if (m) return m[1];
    }

    // Old reddit
    const oldMeta = document.querySelector("meta[name='username']");
    if (oldMeta) return oldMeta.getAttribute("content") || "";

    // Last-ditch — look for a header link with /user/<name> matching itself
    const headerLinks = document.querySelectorAll("header a[href^='/user/'], nav a[href^='/user/']");
    for (const a of headerLinks) {
      const t = (a.textContent || "").trim().replace(/^u\//, "");
      if (t) return t;
    }
    return "";
  }

  let loggedInUser = "";

  // ---------- page context ----------
  function getPageContext() {
    const url = location.href;
    const path = location.pathname.split("/").filter(Boolean);
    const isOld = url.includes("old.reddit.com");
    const subIdx = path.indexOf("r");
    const subreddit = subIdx >= 0 ? path[subIdx + 1] || "" : "";
    const isSubmit = path.includes("submit");
    const commentsIdx = path.indexOf("comments");
    const isCommentPermalink = commentsIdx >= 0 && path.length > commentsIdx + 3;
    const isPostPermalink = commentsIdx >= 0 && !isCommentPermalink;
    return { url, isOld, subreddit, isSubmit, isPostPermalink, isCommentPermalink };
  }

  // ---------- field extraction (post permalink) ----------
  function readPostTitle() {
    const candidates = [
      "shreddit-post h1",
      "shreddit-post [slot='title']",
      "[data-test-id='post-content'] h1",
      "h1[id^='post-title']",
      ".sitetable .thing.link a.title",
      "h1",
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const v = (el.textContent || "").trim();
        if (v) return v;
      }
    }
    return "";
  }

  function readPostBody() {
    const candidates = [
      "shreddit-post [slot='text-body']",
      "[data-test-id='post-content'] [data-click-id='text']",
      ".sitetable .thing .usertext-body .md",
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const v = (el.textContent || "").trim();
        if (v) return v.slice(0, 1500);
      }
    }
    return "";
  }

  // ---------- field extraction (submit page) ----------
  function readSubmitTitle() {
    const candidates = [
      'faceplate-textarea-input[name="title"] textarea',
      'textarea[name="title"]',
      'input[name="title"]',
      '[placeholder*="Title" i]',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const v = (el.value ?? el.textContent ?? "").trim();
        if (v) return v;
      }
    }
    return "";
  }

  function readSubmitBody() {
    const candidates = [
      'div[contenteditable="true"][data-testid*="markdown" i]',
      'div[contenteditable="true"][aria-label*="body" i]',
      'div[contenteditable="true"]',
      'textarea[name="text"]',
      'textarea[placeholder*="body" i]',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) {
        const v = (el.value ?? el.textContent ?? "").trim();
        if (v) return v;
      }
    }
    return "";
  }

  // ---------- intent firing ----------
  async function fireIntent(intent) {
    intent.intentId = crypto.randomUUID();
    intent.createdAt = Date.now();
    intent.pageUrl = location.href;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "openPopupWithIntent",
        intent,
      });
      if (res && res.success === false && res.fallback === "badge") {
        flashToast("Click the KarmaFarm icon in your toolbar to continue.");
      }
    } catch (err) {
      console.warn("[KarmaFarm] trigger send failed:", err);
      flashToast("KarmaFarm: click the extension icon to continue.");
    }
  }

  // ---------- ephemeral toast (fallback path) ----------
  function flashToast(msg) {
    const t = document.createElement("div");
    t.textContent = msg;
    t.style.cssText = `
      position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
      background: #13132a; color: #fff; padding: 10px 18px; border-radius: 999px;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui;
      box-shadow: 0 6px 20px rgba(0,0,0,0.25); z-index: 2147483647;
      animation: kfToast 3.4s ease forwards;
    `;
    const kf = document.createElement("style");
    kf.textContent = `@keyframes kfToast{0%{opacity:0;transform:translate(-50%,8px)}10%,85%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,-8px)}}`;
    document.head.appendChild(kf);
    document.body.appendChild(t);
    setTimeout(() => { t.remove(); kf.remove(); }, 3600);
  }

  // ---------- trigger element ----------
  function makeTrigger(label, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "kf-trigger";
    btn.setAttribute(KF_ATTR, "1");
    btn.innerHTML = `<span class="kf-trigger-logo">⚡</span><span>${label}</span>`;
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      btn.disabled = true;
      try { await onClick(); } finally {
        setTimeout(() => { btn.disabled = false; }, 800);
      }
    });
    return btn;
  }

  // Split-button: main action + chevron menu (With context / Promote my thing)
  // The default click action is `onContext`; the chevron menu surfaces both.
  function makeSplitTrigger(label, onContext, onPromote) {
    const wrap = document.createElement("span");
    wrap.className = "kf-split";
    wrap.setAttribute(KF_ATTR, "1");

    const main = makeTrigger(label, onContext);
    wrap.appendChild(main);

    const chevron = document.createElement("button");
    chevron.type = "button";
    chevron.className = "kf-chevron";
    chevron.setAttribute("aria-label", "More options");
    chevron.textContent = "▾";

    let openMenu = null;
    function closeMenu() {
      if (openMenu) { openMenu.remove(); openMenu = null; }
      document.removeEventListener("click", closeMenuOnOutside, true);
      document.removeEventListener("keydown", closeMenuOnEscape);
    }
    function closeMenuOnOutside(e) {
      if (openMenu && !openMenu.contains(e.target) && !chevron.contains(e.target)) closeMenu();
    }
    function closeMenuOnEscape(e) {
      if (e.key === "Escape") closeMenu();
    }

    chevron.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (openMenu) { closeMenu(); return; }

      const rect = chevron.getBoundingClientRect();
      const menu = document.createElement("div");
      menu.className = "kf-menu";
      menu.style.left = Math.max(8, rect.right - 220) + "px";
      menu.style.top = (rect.bottom + 6) + "px";

      const mkItem = (text, sub, fn) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "kf-menu-item";
        b.innerHTML = `${text}<span class="kf-menu-item-sub">${sub}</span>`;
        b.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          closeMenu();
          await fn();
        });
        return b;
      };
      menu.appendChild(mkItem("With context", "Use the current page as context.", onContext));
      menu.appendChild(mkItem("Promote my thing", "Use your project + subreddit rules.", onPromote));

      document.body.appendChild(menu);
      openMenu = menu;
      setTimeout(() => {
        document.addEventListener("click", closeMenuOnOutside, true);
        document.addEventListener("keydown", closeMenuOnEscape);
      }, 0);
    });

    wrap.appendChild(chevron);
    return wrap;
  }

  // ---------- injection: submit page ----------
  function findSubmitAnchor() {
    // Prefer Reddit's Post / Submit button row
    const allBtns = [...document.querySelectorAll("button")];
    for (const b of allBtns) {
      const txt = (b.textContent || "").trim().toLowerCase();
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      if ((txt === "post" || aria === "post") && b.offsetParent !== null) {
        return b.parentElement;
      }
    }
    // Old reddit
    const submitInput = document.querySelector('input[type="submit"][value="submit" i], button[type="submit"]');
    if (submitInput) return submitInput.parentElement;
    return null;
  }

  function injectSubmitTrigger() {
    const ctx = getPageContext();
    if (!ctx.isSubmit) return;

    const baseIntent = () => ({
      mode: "post",
      subreddit: ctx.subreddit,
      postTitle: readSubmitTitle(),
      postBody: readSubmitBody(),
    });

    const anchor = findSubmitAnchor();
    if (!anchor) {
      ensureFloatingTrigger("Post via KarmaFarm", () => fireIntent({ ...baseIntent(), flavor: "context" }));
      return;
    }
    if (anchor.querySelector(`[${KF_ATTR}]`)) return;

    const trigger = makeSplitTrigger(
      "Post via KarmaFarm",
      () => fireIntent({ ...baseIntent(), flavor: "context" }),
      () => fireIntent({ ...baseIntent(), flavor: "promote" }),
    );
    anchor.insertBefore(trigger, anchor.firstChild);
  }

  function ensureFloatingTrigger(label, onClick) {
    if (document.querySelector(`[${KF_ATTR}].kf-trigger-floating`)) return;
    const btn = makeTrigger(label, onClick);
    btn.classList.add("kf-trigger-floating");
    document.body.appendChild(btn);
  }

  // Comment trigger is now handled together with reply triggers via
  // injectComposerTriggers — we inject into each open composer's
  // action-bar-right slot, alongside Reddit's Cancel / Comment buttons.

  // ---------- injection: reply composer (per-comment) ----------
  function readCommentNodeAuthor(commentEl) {
    if (!commentEl) return "";
    return (
      commentEl.getAttribute("author") ||
      commentEl.querySelector("[slot='authorName']")?.textContent?.trim() ||
      commentEl.querySelector("a[href*='/user/']")?.textContent?.replace(/^u\//, "").trim() ||
      commentEl.querySelector(".author")?.textContent?.trim() ||
      ""
    );
  }

  function readCommentNodeText(commentEl) {
    if (!commentEl) return "";
    const bodyEl =
      commentEl.querySelector('[slot="comment"]') ||
      commentEl.querySelector("[data-testid='comment'] .md") ||
      commentEl.querySelector(".usertext-body .md") ||
      commentEl.querySelector(".md") ||
      commentEl.querySelector("p");
    return (bodyEl?.textContent || "").trim();
  }

  function readCommentNodeId(commentEl) {
    if (!commentEl) return "";
    return (
      commentEl.getAttribute("thingid") ||
      commentEl.getAttribute("thing-id") ||
      commentEl.id ||
      commentEl.getAttribute("data-comment-id") ||
      ""
    );
  }

  // ---------- composer detection (used for both comment + reply triggers) ----------
  // The reliable signal across all Reddit DOM variants is: a visible submit
  // button labelled Comment/Reply/Submit whose immediate sibling row contains
  // a visible Cancel button. Per-comment action rows ("Reply" link below each
  // comment) lack a Cancel sibling, so they get filtered out.
  function findOpenComposers() {
    const results = [];
    const seen = new Set();

    const allBtns = [...document.querySelectorAll("button")];
    for (const btn of allBtns) {
      if (!btn.offsetParent) continue;
      const txt = (btn.textContent || "").trim().toLowerCase();
      const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
      const looksLikeSubmit =
        txt === "comment" || txt === "reply" || txt === "submit" ||
        aria === "comment" || aria === "reply" || aria === "submit";
      if (!looksLikeSubmit) continue;

      // Walk up a few levels to find an action row that ALSO has a visible Cancel button
      let row = btn.parentElement;
      let foundRow = null;
      for (let i = 0; i < 4 && row; i++) {
        const cancel = [...row.querySelectorAll("button")].find((b) => {
          if (!b.offsetParent) return false;
          const t = (b.textContent || "").trim().toLowerCase();
          const a = (b.getAttribute("aria-label") || "").toLowerCase();
          return t === "cancel" || a === "cancel";
        });
        if (cancel) { foundRow = row; break; }
        row = row.parentElement;
      }
      if (!foundRow) continue;
      if (seen.has(foundRow)) continue;
      seen.add(foundRow);

      const composer = btn.closest(
        "shreddit-composer, shreddit-comment-composer, faceplate-form, form, .usertext-edit"
      ) || foundRow;
      results.push({ composer, actionBar: foundRow });
    }

    // Old reddit: usertext-edit form fallback. The .save button is the submit.
    document.querySelectorAll(".commentarea .usertext-edit form, .commentarea .child .usertext-edit form").forEach((form) => {
      if (!form.offsetParent) return;
      const saveBtn = form.querySelector("button[type='submit'], .save");
      const actionBar = saveBtn?.parentElement;
      if (actionBar && !seen.has(actionBar)) {
        seen.add(actionBar);
        results.push({ composer: form, actionBar });
      }
    });

    return results;
  }

  function classifyComposer(composer) {
    const parentComment = composer.closest("shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id], .comment");
    return parentComment ? { kind: "reply", parentComment } : { kind: "comment", parentComment: null };
  }

  function injectComposerTrigger({ composer, actionBar }) {
    if (!composer || !actionBar) return;
    if (actionBar.querySelector(`[${KF_ATTR}]`)) return;
    if (composer.querySelector(`[${KF_ATTR}][data-kf-composer-injected="1"]`)) return;

    const ctx = getPageContext();
    const { kind, parentComment } = classifyComposer(composer);

    let label, baseIntent;
    if (kind === "reply" && parentComment) {
      const author = readCommentNodeAuthor(parentComment);
      const text = readCommentNodeText(parentComment);
      const redditId = readCommentNodeId(parentComment);
      label = "Reply via KarmaFarm";
      baseIntent = () => ({
        mode: "reply",
        subreddit: ctx.subreddit,
        postTitle: readPostTitle(),
        parentComment: { author, text, redditId },
      });
    } else {
      label = "Comment via KarmaFarm";
      baseIntent = () => ({
        mode: "comment",
        subreddit: ctx.subreddit,
        postTitle: readPostTitle(),
        postBody: readPostBody(),
      });
    }

    const trigger = makeSplitTrigger(
      label,
      () => fireIntent({ ...baseIntent(), flavor: "context" }),
      () => fireIntent({ ...baseIntent(), flavor: "promote" }),
    );
    trigger.classList.add("kf-inline");
    trigger.setAttribute("data-kf-role", kind);
    trigger.setAttribute("data-kf-composer-injected", "1");
    trigger.style.margin = "0";

    // Reddit's slotted row uses flex-row-reverse, so first DOM child is the
    // visually rightmost element. Insert as first child to land to the right
    // of Reddit's Comment submit. For old-reddit or non-reverse layouts the
    // first-child position is still adjacent to the submit button.
    actionBar.insertBefore(trigger, actionBar.firstChild);
  }

  function injectComposerTriggers() {
    findOpenComposers().forEach(injectComposerTrigger);
  }

  // ---------- Phase 3: submission detection ----------
  // We track which comment nodes we've already reported so DOM churn (reflows,
  // SPA re-renders) doesn't re-fire the completion. Set survives this content
  // script's lifetime.
  const reportedRedditIds = new Set();

  function commentNodeAuthor(el) {
    if (!el) return "";
    return (
      el.getAttribute("author") ||
      el.querySelector("[slot='authorName']")?.textContent?.trim() ||
      el.querySelector("a[href*='/user/']")?.textContent?.replace(/^u\//, "").trim() ||
      el.querySelector(".author")?.textContent?.trim() ||
      ""
    );
  }

  function commentNodeText(el) {
    if (!el) return "";
    const bodyEl =
      el.querySelector('[slot="comment"]') ||
      el.querySelector("[data-testid='comment'] .md") ||
      el.querySelector(".usertext-body .md") ||
      el.querySelector(".md") ||
      el.querySelector("p");
    return (bodyEl?.textContent || "").trim();
  }

  function commentNodeRedditId(el) {
    if (!el) return "";
    const raw =
      el.getAttribute("thingid") ||
      el.getAttribute("thing-id") ||
      el.id ||
      el.getAttribute("data-comment-id") ||
      "";
    // Normalize "t1_xxx" form. If we got a raw id without prefix, leave it.
    if (raw && !raw.startsWith("t1_") && !raw.startsWith("t3_") && /^[a-z0-9]+$/i.test(raw)) {
      return "t1_" + raw;
    }
    return raw;
  }

  function buildPermalink() {
    // For comment permalink pages we have post id in path; otherwise current URL is the post page
    const path = location.pathname.split("/").filter(Boolean);
    const commentsIdx = path.indexOf("comments");
    if (commentsIdx >= 0 && path[commentsIdx + 1]) {
      const postId = path[commentsIdx + 1];
      const sub = (() => {
        const i = path.indexOf("r");
        return i >= 0 ? path[i + 1] || "" : "";
      })();
      return { postId, subreddit: sub };
    }
    return { postId: "", subreddit: "" };
  }

  async function reportSubmission(commentEl) {
    const redditId = commentNodeRedditId(commentEl);
    if (!redditId || reportedRedditIds.has(redditId)) return;
    reportedRedditIds.add(redditId);

    const { postId, subreddit } = buildPermalink();
    const finalContent = commentNodeText(commentEl);
    const permalink = postId
      ? `https://www.reddit.com/r/${subreddit}/comments/${postId}/_/${redditId.replace(/^t1_/, "")}/`
      : "";

    try {
      await chrome.runtime.sendMessage({
        type: "completeSubmission",
        result: {
          redditId,
          permalink,
          finalContent,
          subreddit,
          postedAt: Date.now(),
        },
      });
    } catch (err) {
      // Background may not be ready (rare). Drop silently — tracking is best-effort.
    }
  }

  function inspectForOwnComments(root) {
    if (!loggedInUser) return;
    const sel = "shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id], .comment";
    const candidates = root.matches?.(sel)
      ? [root]
      : [...(root.querySelectorAll?.(sel) || [])];
    for (const el of candidates) {
      const author = commentNodeAuthor(el);
      if (author && author === loggedInUser) {
        reportSubmission(el);
      }
    }
  }

  // ---------- main loop ----------
  function injectAll() {
    injectStyles();
    if (!loggedInUser) loggedInUser = detectLoggedInUser();
    injectSubmitTrigger();
    injectComposerTriggers();
  }

  function cleanupStaleTriggers() {
    document.querySelectorAll(`[${KF_ATTR}]`).forEach((el) => {
      const inDoc = document.body && document.body.contains(el);
      if (!inDoc) el.remove();
    });
  }

  injectAll();

  let debounce;
  const observer = new MutationObserver((mutations) => {
    // Inspect newly-added nodes for own-authored comments before debouncing
    // injection (which only runs once per batch).
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) inspectForOwnComments(node);
      }
    }
    clearTimeout(debounce);
    debounce = setTimeout(injectAll, 250);
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  } else {
    document.addEventListener("DOMContentLoaded", () => {
      observer.observe(document.body, { childList: true, subtree: true });
      injectAll();
    }, { once: true });
  }

  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      cleanupStaleTriggers();
      injectAll();
    }
  }, 1000);
})();
