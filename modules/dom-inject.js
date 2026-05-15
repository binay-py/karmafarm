// ===== DOM injection module =====
// Self-contained functions that get serialized and sent to a Reddit tab
// via chrome.scripting.executeScript. Because they run in the page
// context (not the extension context), they can't import anything at
// runtime — every helper they need lives inside their own body.
//
// What lives here:
//   injectFullPost     — fills the Reddit submit form (title + body + flair)
//   injectPostComment  — fills the post-level "Join the conversation" composer
//   injectReply        — replies to a specific comment in a thread
//
// Important: these functions are kept self-contained on purpose. Do NOT
// add module-scope helpers and reference them from inside — the
// serialization will drop those references and the inject will throw in
// the page context. If a helper is shared, duplicate it inside each
// inject function or it will silently break.

/** Fill the Reddit submit form: title + body + optional flair.
 *  Used by the "Post to Reddit" CTA on fullpost result cards. Tolerant
 *  to old.reddit / new.reddit / sh.reddit layouts via multi-strategy
 *  selectors + shadow-DOM piercing. Flair selection is best-effort. */
export function injectFullPost(title, body, flair) {
  const isOldReddit = window.location.href.includes("old.reddit.com");

  function deepQuery(root, selector) {
    const direct = root.querySelector(selector);
    if (direct) return direct;
    const allEls = root.querySelectorAll("*");
    for (const el of allEls) {
      if (el.shadowRoot) {
        const found = el.shadowRoot.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  function findByPlaceholder(text) {
    const lower = text.toLowerCase();
    const inputs = document.querySelectorAll("textarea, input[type='text'], input:not([type])");
    for (const el of inputs) {
      const ph = (el.getAttribute("placeholder") || "").toLowerCase();
      if (ph.includes(lower)) return el;
    }
    const editables = document.querySelectorAll("[contenteditable='true']");
    for (const el of editables) {
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      const dataph = (el.getAttribute("data-placeholder") || "").toLowerCase();
      const ph = (el.getAttribute("placeholder") || "").toLowerCase();
      if (aria.includes(lower) || dataph.includes(lower) || ph.includes(lower)) return el;
    }
    const customs = document.querySelectorAll("faceplate-textarea-input, shreddit-composer, shreddit-post-composer");
    for (const el of customs) {
      if (el.shadowRoot) {
        const inner = el.shadowRoot.querySelector("textarea, input, [contenteditable='true']");
        if (inner) {
          const ph = (inner.getAttribute("placeholder") || el.getAttribute("placeholder") || "").toLowerCase();
          if (ph.includes(lower)) return inner;
        }
      }
      const ph = (el.getAttribute("placeholder") || "").toLowerCase();
      if (ph.includes(lower)) {
        const inner = el.querySelector("textarea, input, [contenteditable='true']");
        if (inner) return inner;
        return el;
      }
    }
    return null;
  }

  function findButtonByText(text) {
    const lower = text.toLowerCase();
    const buttons = document.querySelectorAll("button, [role='button']");
    for (const btn of buttons) {
      if (btn.textContent.trim().toLowerCase().includes(lower)) return btn;
    }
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

  // Local helper — duplicated per inject function on purpose (see header).
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function simulateInput(el, text) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    // Paste FIRST so Lexical turns \n\n into real <p> nodes. Subtlety:
    // dispatchEvent returns FALSE when a listener called preventDefault,
    // which is exactly what Lexical does after it consumes the paste.
    // We invert the check — !ok means the handler took ownership and
    // inserted the content; falling through to execCommand on that
    // branch would double-insert.
    let pasteConsumed = false;
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const htmlParas = String(text)
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");
      dt.setData("text/html", htmlParas);
      const ok = el.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        })
      );
      pasteConsumed = !ok;
    } catch (_) { /* fall through */ }
    if (pasteConsumed) return true;
    if (document.execCommand("insertText", false, text)) return true;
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
    let titleEl = findByPlaceholder("title");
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
    let bodyEl = findByPlaceholder("body text") || findByPlaceholder("body");
    if (!bodyEl) {
      const editables = document.querySelectorAll("div[contenteditable='true']");
      for (const el of editables) {
        const aria = (el.getAttribute("aria-label") || "").toLowerCase();
        const role = el.getAttribute("role") || "";
        if (role === "textbox" || aria.includes("body") || aria.includes("post") || aria.includes("editor") || aria.includes("text")) {
          bodyEl = el;
          break;
        }
      }
      if (!bodyEl && editables.length > 0) {
        bodyEl = editables[editables.length - 1];
      }
    }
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

      function closeFlairPicker() {
        const closeBtn = findButtonByText("close") || findButtonByText("back") ||
          document.querySelector("button[aria-label='Close' i]") ||
          document.querySelector("button[aria-label='Back' i]");
        if (closeBtn) { closeBtn.click(); return; }
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
        const backdrop = document.querySelector("[class*='overlay']") || document.querySelector("[class*='backdrop']");
        if (backdrop) backdrop.click();
      }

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

      setTimeout(() => {
        const available = scrapeFlairOptions();
        if (available.length === 0) { closeFlairPicker(); return; }

        const lowerFlair = flair.toLowerCase();
        let best = available.find(f => f.text.toLowerCase() === lowerFlair);
        if (!best) best = available.find(f => f.text.toLowerCase().includes(lowerFlair) || lowerFlair.includes(f.text.toLowerCase()));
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
          closeFlairPicker();
        }
      }, 800);
    }, 500);
  }
}

/** Fill the post-level "Join the conversation" composer.
 *
 *  The non-obvious gotcha: Reddit has multiple data-testid="trigger-button"
 *  elements on a comment page (the in-flow composer + the sticky-bottom
 *  composer + reply form triggers). A naive querySelectorAll-and-take-first
 *  returns the zero-rect HIDDEN one — clicking that does nothing.
 *  This function collects ALL candidates across every open shadow root
 *  and picks the one with width > 0 && height > 0. Everything else
 *  (event dispatch, focus handling, polling) follows standard practice. */
export function injectPostComment(text) {
  const isOldReddit = window.location.href.includes("old.reddit.com");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function walkShadowAll(root, predicate, out) {
    out = out || [];
    const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of all) {
      try { if (predicate(el)) out.push(el); } catch (_) {}
      if (el.shadowRoot) walkShadowAll(el.shadowRoot, predicate, out);
    }
    return out;
  }
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  function isInsideTrigger(el) {
    let cur = el;
    while (cur) {
      if (cur.getAttribute && cur.getAttribute("data-testid") === "trigger-button") return true;
      const next = cur.parentNode || cur.host;
      cur = next && next.nodeType === 11 ? next.host : next;
    }
    return false;
  }

  function findVisibleTrigger() {
    const all = walkShadowAll(document, (el) =>
      el.getAttribute &&
      el.getAttribute("data-testid") === "trigger-button" &&
      (el.getAttribute("placeholder") || "").toLowerCase().includes("join the conversation")
    );
    return all.find(isVisible) || null;
  }

  // Find a visible editor that's already open and ready to receive text.
  // Tried in priority order — Lexical editors first (role=textbox or
  // data-lexical-editor), then any visible contenteditable, then real
  // textareas. The trigger's hidden internal surfaces are excluded via
  // isVisible (height=0) + isInsideTrigger (ancestor check).
  function findVisibleEditor() {
    // Tier 1: explicit Lexical / textbox-role editors — strongest signal.
    let ces = walkShadowAll(document, (el) =>
      el.matches && (
        el.matches("[contenteditable='true'][role='textbox']") ||
        el.matches("[data-lexical-editor='true']")
      )
    );
    let ce = ces.find((el) => isVisible(el) && !isInsideTrigger(el));
    if (ce) return { type: "contenteditable", el: ce };

    // Tier 2: any visible contenteditable outside the trigger. Reddit
    // sometimes mounts the expanded composer without role=textbox on the
    // editor element. This catches that variant.
    ces = walkShadowAll(document, (el) =>
      el.matches && el.matches("[contenteditable='true']")
    );
    ce = ces.find((el) => isVisible(el) && !isInsideTrigger(el));
    if (ce) return { type: "contenteditable", el: ce };

    // Tier 3: real textareas — old reddit + edge cases.
    const tas = walkShadowAll(document, (el) => el.tagName === "TEXTAREA");
    const ta = tas.find((el) =>
      isVisible(el) && el.id !== "innerTextArea" && !isInsideTrigger(el)
    );
    if (ta) return { type: "textarea", el: ta };
    return null;
  }

  function clearAndFillEditable(editable, value) {
    editable.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editable);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand && document.execCommand("delete", false);
    } catch (_) {}

    // Reddit's composer is Lexical-based. Try a synthetic paste FIRST so
    // Lexical's paste handler reads the text/html clipboard payload and
    // creates real paragraph nodes from \n\n.
    //
    // Subtlety: dispatchEvent returns FALSE when a listener called
    // preventDefault — and Lexical's handler always does after it consumes
    // the paste. That's success, not failure. We invert the check:
    //   ok = false → Lexical consumed the paste → done
    //   ok = true  → no listener took it (synthetic events have no
    //                default paste behavior) → fall through to execCommand
    let pasteConsumed = false;
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      const htmlParas = String(value)
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");
      dt.setData("text/html", htmlParas);
      const ok = editable.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        })
      );
      // !ok means preventDefault was called → the listener took ownership
      // of the paste and inserted the content. Returning true here prevents
      // the execCommand fallback from inserting a duplicate copy.
      pasteConsumed = !ok;
    } catch (_) { /* fall through to execCommand fallback */ }

    if (pasteConsumed) return true;

    // Last-resort fallback. Newlines may collapse here, but at least the
    // text gets in. Only reached when the synthetic paste event had no
    // listener or the listener didn't preventDefault.
    if (document.execCommand && document.execCommand("insertText", false, value)) return true;
    return false;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fillTextarea(el, value) {
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(el, ""); else el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function centerInView(el) {
    try { el.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) {}
    setTimeout(() => {
      try {
        const rect = el.getBoundingClientRect();
        if (rect.bottom < 80 || rect.top > window.innerHeight - 80) {
          const targetY = rect.top + window.scrollY - (window.innerHeight / 2) + (rect.height / 2);
          window.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
        }
        el.focus();
      } catch (_) {}
    }, 150);
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // Activate the collapsed trigger. The key insight: dispatch on the
  // DEEPLY-RENDERED element at the trigger's coords (not on the host) —
  // Reddit's expand listener filters by event.target and ignores clicks
  // landing on the trigger host. The full event chain below was arrived
  // at by trial; every piece pulled its weight, don't trim without
  // re-testing (minimal versions failed in testing).
  function activateTrigger(trigger) {
    const rect = trigger.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const target = deepElementFromPoint(cx, cy) || trigger;

    const innerTextarea = trigger.shadowRoot?.querySelector("textarea, [contenteditable]");
    if (innerTextarea) {
      try { innerTextarea.focus({ preventScroll: true }); } catch (_) {}
      try { innerTextarea.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true })); } catch (_) {}
      try { innerTextarea.dispatchEvent(new FocusEvent("focus", { bubbles: false, composed: true })); } catch (_) {}
    }

    const init = {
      bubbles: true, cancelable: true, composed: true, view: window,
      detail: 1, button: 0, buttons: 0, clientX: cx, clientY: cy,
      pointerType: "mouse", isPrimary: true,
    };
    try { target.dispatchEvent(new PointerEvent("pointerover", init)); } catch (_) {}
    try { target.dispatchEvent(new PointerEvent("pointerenter", init)); } catch (_) {}
    try { target.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (_) {}
    try { target.dispatchEvent(new MouseEvent("mousedown", init)); } catch (_) {}
    try { target.dispatchEvent(new PointerEvent("pointerup", init)); } catch (_) {}
    try { target.dispatchEvent(new MouseEvent("mouseup", init)); } catch (_) {}
    try { target.dispatchEvent(new MouseEvent("click", init)); } catch (_) {}
    try { target.click?.(); } catch (_) {}
    try { trigger.click?.(); } catch (_) {}
  }

  async function fill() {
    if (isOldReddit) {
      const form = document.querySelector(".commentarea form.usertext.cloneable") ||
                   document.querySelector(".commentarea form.usertext");
      const textarea = form?.querySelector("textarea");
      if (textarea) {
        textarea.scrollIntoView({ behavior: "smooth", block: "center" });
        fillTextarea(textarea, text);
        return { success: true };
      }
      return { success: false, error: "Old Reddit composer not found" };
    }

    // Already expanded? Fill directly.
    const pre = findVisibleEditor();
    if (pre) {
      if (pre.type === "contenteditable") {
        if (clearAndFillEditable(pre.el, text)) { centerInView(pre.el); return { success: true }; }
      } else {
        fillTextarea(pre.el, text);
        centerInView(pre.el);
        return { success: true };
      }
    }

    // Find the visible trigger. Poll briefly for lazy-loaded composers.
    let trigger = findVisibleTrigger();
    for (let i = 0; !trigger && i < 20; i++) {
      await sleep(100);
      trigger = findVisibleTrigger();
    }
    if (!trigger) {
      return { success: false, error: "Couldn't find the 'Join the conversation' box. Scroll to the comments section, then try again." };
    }

    trigger.scrollIntoView({ behavior: "smooth", block: "center" });
    await sleep(300);
    activateTrigger(trigger);

    // Poll for the expanded editor (up to ~3s).
    for (let i = 0; i < 30; i++) {
      await sleep(100);
      const post = findVisibleEditor();
      if (!post) continue;
      if (post.type === "contenteditable") {
        if (clearAndFillEditable(post.el, text)) { centerInView(post.el); return { success: true }; }
      } else {
        fillTextarea(post.el, text);
        centerInView(post.el);
        return { success: true };
      }
    }
    return { success: false, error: "Clicked the comment box but the editor never became visible." };
  }

  return fill();
}

/** Reply to a specific comment in a thread.
 *
 *  Matches the comment by author + text snippet first (most reliable),
 *  falls back to index-based matching with the same selectors content.js
 *  uses (so indices stay in sync). After click-to-open-reply-editor,
 *  polls for the editor, fills it, then polls for the submit button.
 *  Reports back via a `data-reply-result` attribute on documentElement
 *  (asynchronous result channel since the popup may close before submit). */
export function injectReply(commentIdx, replyText, commentText, commentAuthor) {
  const isOldReddit = window.location.href.includes("old.reddit.com");

  function findTargetComment() {
    if (isOldReddit) {
      const comments = document.querySelectorAll(".comment");
      if (commentText) {
        for (const el of comments) {
          const body = el.querySelector(".usertext-body .md")?.textContent?.trim() || "";
          const author = el.querySelector(".author")?.textContent?.trim() || "";
          if (body && body.includes(commentText.slice(0, 80)) && (!commentAuthor || author === commentAuthor)) return el;
        }
      }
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
      const commentEls = document.querySelectorAll(
        "shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]"
      );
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

  // Local helper — duplicated per inject function on purpose (see header).
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function simulateInput(el, text) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    // Paste FIRST so Lexical turns \n\n into real <p> nodes. !ok means
    // a listener called preventDefault and consumed the paste; falling
    // through to execCommand would double-insert.
    let pasteConsumed = false;
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const htmlParas = String(text)
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");
      dt.setData("text/html", htmlParas);
      const ok = el.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        })
      );
      pasteConsumed = !ok;
    } catch (_) { /* fall through */ }
    if (pasteConsumed) return true;
    if (document.execCommand("insertText", false, text)) return true;
    if (!el.textContent || el.textContent.trim().length === 0) el.textContent = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    el.dispatchEvent(new Event("keyup", { bubbles: true }));
    return true;
  }

  function setNativeValue(textarea, text) {
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, "value"
    )?.set || Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, "value"
    )?.set;
    if (nativeInputValueSetter) nativeInputValueSetter.call(textarea, text);
    else textarea.value = text;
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
    const editor =
      targetComment.querySelector("[contenteditable='true']") ||
      targetComment.querySelector("div[role='textbox']") ||
      document.querySelector("div[contenteditable='true'][class*='comment']");
    if (editor) {
      simulateInput(editor, replyText);
      return true;
    }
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

  function clickSubmit(targetComment) {
    if (isOldReddit) {
      const submitBtn = targetComment.querySelector(".usertext-edit button[type='submit'], .usertext-edit .save");
      if (submitBtn) { submitBtn.click(); return true; }
      return false;
    }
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
    const composers = targetComment.querySelectorAll("shreddit-composer, shreddit-comment-composer, faceplate-form");
    for (const comp of composers) {
      if (comp.shadowRoot) {
        const btn = comp.shadowRoot.querySelector("button[type='submit'], button[slot='submit-button']");
        if (btn) { btn.click(); return true; }
      }
    }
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
        btn.offsetParent !== null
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

    let attempts = 0;
    const maxAttempts = 15;
    const delay = isOldReddit ? 500 : 400;
    let filled = false;

    function poll() {
      attempts++;
      if (!filled) {
        if (fillEditor(targetComment)) {
          filled = true;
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

    function submitPoll(submitAttempts) {
      if (submitAttempts > 8) {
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
