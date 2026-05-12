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
    `;
    document.head.appendChild(style);
  }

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

    const anchor = findSubmitAnchor();
    if (!anchor) {
      // Fallback: floating button
      ensureFloatingTrigger("Post via KarmaFarm", () => fireIntent({
        mode: "post",
        flavor: "context",
        subreddit: ctx.subreddit,
        postTitle: readSubmitTitle(),
        postBody: readSubmitBody(),
      }));
      return;
    }
    if (anchor.querySelector(`[${KF_ATTR}]`)) return;

    const trigger = makeTrigger("Post via KarmaFarm", () => fireIntent({
      mode: "post",
      flavor: "context",
      subreddit: ctx.subreddit,
      postTitle: readSubmitTitle(),
      postBody: readSubmitBody(),
    }));
    anchor.insertBefore(trigger, anchor.firstChild);
  }

  function ensureFloatingTrigger(label, onClick) {
    if (document.querySelector(`[${KF_ATTR}].kf-trigger-floating`)) return;
    const btn = makeTrigger(label, onClick);
    btn.classList.add("kf-trigger-floating");
    document.body.appendChild(btn);
  }

  // ---------- injection: post permalink top-level commenter ----------
  function findCommentAnchor() {
    // shreddit "Join the conversation" composer (collapsed placeholder)
    const placeholder = document.querySelector(
      'faceplate-tracker[noun="comment_composer"], shreddit-comment-composer, [data-testid="comment-composer"]'
    );
    if (placeholder && placeholder.offsetParent !== null) {
      return placeholder.parentElement;
    }
    // Fallback: find an element whose text is exactly "Join the conversation"
    const all = document.querySelectorAll("button, input, textarea, div, span");
    for (const el of all) {
      const txt = (el.textContent || el.placeholder || "").trim().toLowerCase();
      if (txt === "join the conversation") {
        let host = el;
        for (let i = 0; i < 4 && host && host.parentElement; i++) host = host.parentElement;
        return host;
      }
    }
    return null;
  }

  function injectCommentTrigger() {
    const ctx = getPageContext();
    if (!ctx.isPostPermalink) return;

    const anchor = findCommentAnchor();
    if (!anchor) return;
    if (anchor.querySelector(`[${KF_ATTR}][data-kf-role="comment"]`)) return;

    const trigger = makeTrigger("Comment via KarmaFarm", () => fireIntent({
      mode: "comment",
      flavor: "context",
      subreddit: ctx.subreddit,
      postTitle: readPostTitle(),
      postBody: readPostBody(),
    }));
    trigger.setAttribute("data-kf-role", "comment");
    trigger.style.margin = "8px 0";
    trigger.style.display = "flex";
    trigger.style.width = "fit-content";
    anchor.insertAdjacentElement("afterend", trigger);
  }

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

  function findOpenReplyComposers() {
    // Reddit reply composers carry a "Reply to u/..." placeholder. Detect those.
    const composers = [];
    const candidates = document.querySelectorAll(
      "shreddit-composer, shreddit-comment-composer, [contenteditable='true']"
    );
    for (const c of candidates) {
      const placeholder = (c.getAttribute("placeholder") || c.querySelector("[placeholder]")?.getAttribute("placeholder") || "").toLowerCase();
      const visibleText = (c.querySelector("[aria-label]")?.getAttribute("aria-label") || "").toLowerCase();
      const looksLikeReply = /^reply to /i.test(placeholder) || /^reply to /i.test(visibleText);
      // For shreddit-composers nested inside a comment, also treat as reply
      const inComment = c.closest("shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]");
      if (looksLikeReply || inComment) composers.push(c);
    }
    // Old-reddit reply form
    document.querySelectorAll(".commentarea .child .usertext-edit, .commentarea .usertext-edit form")
      .forEach((c) => composers.push(c));
    return composers;
  }

  function findComposerActionRow(composer) {
    // Locate the row holding Reddit's Cancel/Comment buttons
    let actionRow = null;
    const allBtns = composer.querySelectorAll("button");
    for (const b of allBtns) {
      const txt = (b.textContent || "").trim().toLowerCase();
      if (txt === "comment" || txt === "reply" || txt === "submit") {
        actionRow = b.parentElement;
        break;
      }
    }
    return actionRow;
  }

  function injectReplyTriggerOn(composer) {
    if (composer.querySelector(`[${KF_ATTR}][data-kf-role="reply"]`)) return;
    const parentComment = composer.closest("shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id], .comment");
    if (!parentComment) return;

    const author = readCommentNodeAuthor(parentComment);
    const text = readCommentNodeText(parentComment);
    const redditId = readCommentNodeId(parentComment);

    const ctx = getPageContext();
    const trigger = makeTrigger("Reply via KarmaFarm", () => fireIntent({
      mode: "reply",
      flavor: "context",
      subreddit: ctx.subreddit,
      postTitle: readPostTitle(),
      parentComment: { author, text, redditId },
    }));
    trigger.setAttribute("data-kf-role", "reply");
    trigger.style.margin = "4px 0";

    const actionRow = findComposerActionRow(composer);
    if (actionRow) {
      actionRow.insertBefore(trigger, actionRow.firstChild);
    } else {
      composer.appendChild(trigger);
    }
  }

  function injectReplyTriggers() {
    const composers = findOpenReplyComposers();
    composers.forEach(injectReplyTriggerOn);
  }

  // ---------- main loop ----------
  function injectAll() {
    injectStyles();
    injectSubmitTrigger();
    injectCommentTrigger();
    injectReplyTriggers();
  }

  function cleanupStaleTriggers() {
    document.querySelectorAll(`[${KF_ATTR}]`).forEach((el) => {
      const inDoc = document.body && document.body.contains(el);
      if (!inDoc) el.remove();
    });
  }

  injectAll();

  let debounce;
  const observer = new MutationObserver(() => {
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
