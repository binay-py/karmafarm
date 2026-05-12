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

  // ---------- main loop ----------
  function injectAll() {
    injectStyles();
    injectSubmitTrigger();
    // Phase 2 will add: comment + reply triggers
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
