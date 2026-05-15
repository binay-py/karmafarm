// DOM-injection helpers — self-contained functions that run in the
// Reddit page context via chrome.scripting.executeScript. They live in
// their own module so popup.js can stay focused on popup-side state.
import {
  injectFullPost,
  injectPostComment,
  injectReply,
} from "../modules/dom-inject.js";

import {
  consumeIfFresh as kfConsumeIfFresh,
  clearAllStaleKeyed as kfClearAllStaleKeyed,
  isRunning as kfIsRunning,
  recordRunning as kfRecordRunning,
  LAST_GEN_KEY, LAST_IDEAS_KEY, LAST_PERSONAS_KEY, LAST_STUDY_KEY,
} from "../modules/op-lifecycle.js";

import {
  loadPersonas,
  consumeMigrationNotice,
  addPersona,
  removePersona,
  updatePersona,
} from "../modules/persona-store.js";

document.addEventListener("DOMContentLoaded", async () => {
  // ===== Webmatrices Pro gate =====
  //
  // KarmaFarm is paid-only — no free trial. Block ALL feature wiring
  // until we've confirmed the user is signed in AND has paid via
  // /api/extension/validate. Background routes the AUTH_CHECK message
  // through WebmatricesAuth.checkAuth() (cookie-based session,
  // zero-cache, live every popup open).
  //
  // Three states:
  //   not authenticated → show #wmLockedView (sign-in + unlock buttons)
  //   authenticated but unpaid → show #wmPaywallView (unlock only)
  //   authenticated + paid → show #wmMainView, wire the rest of the popup
  const wmLockedView   = document.getElementById("wmLockedView");
  const wmPaywallView  = document.getElementById("wmPaywallView");
  const wmMainView     = document.getElementById("wmMainView");
  const wmBtnLogin     = document.getElementById("wmBtnLogin");
  const wmBtnUnlock    = document.getElementById("wmBtnUnlock");
  const wmBtnUnlockPaid = document.getElementById("wmBtnUnlockPaid");

  wmBtnLogin?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_LOGIN" });
    window.close();
  });
  const openCheckout = () => {
    chrome.runtime.sendMessage({ type: "OPEN_CHECKOUT" });
    window.close();
  };
  wmBtnUnlock?.addEventListener("click", openCheckout);
  wmBtnUnlockPaid?.addEventListener("click", openCheckout);

  let wmAuthState;
  try {
    wmAuthState = await chrome.runtime.sendMessage({ type: "AUTH_CHECK" });
  } catch (e) {
    console.warn("[wm] AUTH_CHECK failed:", e?.message || e);
    wmAuthState = { authenticated: false, reason: "network_error" };
  }

  const isAuthed = !!wmAuthState?.authenticated;
  const isPaid = !!wmAuthState?.usage?.isPaid;

  if (!isAuthed) {
    if (wmLockedView) wmLockedView.hidden = false;
    if (wmMainView)   wmMainView.hidden = true;
    return;  // Abort: don't wire any feature handlers.
  }
  if (!isPaid) {
    if (wmPaywallView) wmPaywallView.hidden = false;
    if (wmMainView)    wmMainView.hidden = true;
    return;
  }
  // Authenticated + paid → show the real UI.
  if (wmMainView) wmMainView.hidden = false;

  // One-time notice: if legacy personas were wiped on first load after the
  // samples-only redesign, surface a toast so the user knows their old
  // saved personas are gone and they need to re-run Suggest to rebuild.
  try {
    if (await consumeMigrationNotice()) {
      // showToast is defined below in this same scope; use setTimeout so
      // the toast fires after the rest of the popup finishes initializing.
      setTimeout(() => {
        if (typeof showToast === "function") {
          showToast(
            "Personas have been upgraded to a simpler shape. Open a Reddit sub and run Suggest to regenerate.",
            5000
          );
        }
      }, 250);
    }
  } catch (_) { /* notice is cosmetic; storage errors are silent */ }

  // ===== Reusable custom dropdown =====
  // Wraps a native <select> with a UI-matched trigger + menu. The native
  // select stays in the DOM (hidden) as the source of truth so callsites
  // that read .value / .addEventListener("change", ...) keep working.
  // Call enhanceSelect(selectEl) once; call refreshSelect(selectEl)
  // whenever the option set changes (after dynamic re-population).
  // Reusable combobox: hides the native <select>, replaces its trigger
  // with an <input> that acts as BOTH the label of the currently-selected
  // option (when closed) and the search filter (when open). Click/focus
  // to open, type to filter, click an option to select.
  function enhanceSelect(selectEl) {
    if (!selectEl || selectEl.dataset.kfEnhanced === "1") return;
    selectEl.dataset.kfEnhanced = "1";

    const wrap = document.createElement("div");
    wrap.className = "kf-select-wrap";
    selectEl.parentNode.insertBefore(wrap, selectEl);
    wrap.appendChild(selectEl);
    selectEl.classList.add("kf-select-native");

    const trigger = document.createElement("input");
    trigger.type = "text";
    trigger.className = "kf-select-trigger";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("autocomplete", "off");
    trigger.setAttribute("spellcheck", "false");
    trigger.setAttribute("readonly", "");   // editable only while the menu is open
    wrap.appendChild(trigger);

    const chevron = document.createElement("span");
    chevron.className = "kf-select-chevron";
    chevron.textContent = "▾";
    chevron.setAttribute("aria-hidden", "true");
    wrap.appendChild(chevron);

    const menu = document.createElement("ul");
    menu.className = "kf-select-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    wrap.appendChild(menu);

    let optionsContainer = null;

    function currentLabel() {
      return selectEl.options[selectEl.selectedIndex]?.textContent || "";
    }

    function render() {
      // Reset trigger to the current option's label whenever the model
      // changes from outside (refreshSelect, change event, etc.).
      // The `data-placeholder` attribute on the underlying <select>
      // drives the empty-state text shown when nothing is selected.
      trigger.placeholder = selectEl.getAttribute("data-placeholder") || "";
      if (!wrap.classList.contains("open")) {
        trigger.value = currentLabel();
      }
      menu.innerHTML = "";
      optionsContainer = document.createElement("div");
      optionsContainer.className = "kf-select-options";
      menu.appendChild(optionsContainer);

      // Empty-state row — when the underlying <select> has no options the
      // user opens the dropdown to nothing. Show a non-clickable "Nothing
      // to select" line so the dropdown communicates that explicitly
      // instead of looking like a render bug.
      if (selectEl.options.length === 0) {
        const empty = document.createElement("li");
        empty.className = "kf-select-option kf-select-empty";
        empty.setAttribute("aria-disabled", "true");
        empty.textContent = "Nothing to select";
        optionsContainer.appendChild(empty);
      }

      const current = selectEl.value;
      for (const opt of selectEl.options) {
        const li = document.createElement("li");
        li.className = "kf-select-option";
        li.setAttribute("role", "option");
        li.setAttribute("data-value", opt.value);
        li.setAttribute("tabindex", "-1");
        if (opt.value === current) li.setAttribute("aria-selected", "true");
        const text = document.createElement("span");
        text.className = "kf-select-option-text";
        text.textContent = opt.textContent;
        li.appendChild(text);
        // If the underlying <option> carries a data-kf-kind hint, render
        // a small badge so the user sees "promoter" / "default" in plain
        // text — the 🎯 icon alone is too cryptic on its own.
        const kfKind = opt.getAttribute("data-kf-kind");
        if (kfKind) {
          const badge = document.createElement("span");
          badge.className = "kf-select-option-badge kf-kind-" + kfKind;
          badge.textContent = kfKind === "promote" ? "promoter"
            : kfKind === "default" ? "default" : kfKind;
          li.appendChild(badge);
        }
        // mousedown (not click) so we fire BEFORE the trigger's blur
        // handler closes the menu and discards the input's filter text.
        li.addEventListener("mousedown", (e) => {
          e.preventDefault();
          pick(opt.value);
        });
        // Keyboard navigation when focus is on the option list.
        li.addEventListener("keydown", (e) => {
          const visible = Array.from(optionsContainer.querySelectorAll(".kf-select-option:not([hidden])"));
          const i = visible.indexOf(li);
          if (e.key === "ArrowDown") {
            e.preventDefault();
            visible[(i + 1) % visible.length]?.focus();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            visible[(i - 1 + visible.length) % visible.length]?.focus();
          } else if (e.key === "Home") {
            e.preventDefault();
            visible[0]?.focus();
          } else if (e.key === "End") {
            e.preventDefault();
            visible[visible.length - 1]?.focus();
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            pick(opt.value);
            trigger.blur();
          } else if (e.key === "Escape") {
            e.preventDefault();
            close();
            trigger.focus();
          } else if (e.key === "Tab") {
            close();
          }
        });
        optionsContainer.appendChild(li);
      }
    }

    function pick(value) {
      if (selectEl.value !== value) {
        selectEl.value = value;
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      trigger.value = currentLabel();
      close();
      // Drop focus so the next click re-fires the focus event and reopens
      // cleanly; without this, the user has to click off then back on.
      trigger.blur();
    }

    function applyFilter(q) {
      if (!optionsContainer) return;
      const needle = String(q || "").toLowerCase().trim();
      const items = Array.from(optionsContainer.querySelectorAll(".kf-select-option"));

      if (!needle) {
        // No query — restore everything visible in original order.
        items.forEach((li, i) => { li.hidden = false; li.dataset.kfOrder = String(i); });
        items.sort((a, b) => Number(a.dataset.kfOrder) - Number(b.dataset.kfOrder));
        items.forEach((li) => optionsContainer.appendChild(li));
        return;
      }

      // Score each option: starts-with > word-start > substring > no match.
      const scored = items.map((li, i) => {
        const txt = li.textContent.toLowerCase();
        const idx = txt.indexOf(needle);
        if (idx === -1) return { li, score: -1, orig: i };
        let score = 0;
        if (idx === 0) score = 3;
        else if (/\s/.test(txt[idx - 1] || "")) score = 2;
        else score = 1;
        return { li, score, orig: i };
      });

      scored.sort((a, b) => {
        if (a.score !== b.score) return b.score - a.score;   // higher score first
        return a.orig - b.orig;                              // stable tie-break
      });

      // Hide non-matches, re-append matches in scored order.
      for (const { li, score } of scored) {
        li.hidden = score < 0;
        if (!li.hidden) optionsContainer.appendChild(li);
      }
    }

    function open() {
      if (selectEl.disabled) return;
      wrap.classList.add("open");
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      // Become editable so user can type to filter.
      trigger.removeAttribute("readonly");
      render();
      // Select-all so user can immediately type to replace, OR keep typing
      // to refine. Defer so the focus event doesn't fight with the click.
      setTimeout(() => trigger.select(), 0);
      setTimeout(() => document.addEventListener("mousedown", onOutsideClick), 0);
    }
    function close() {
      wrap.classList.remove("open");
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      // Restore the trigger to the selected label (discards any unsubmitted filter text)
      // and lock it back to a display-only state.
      trigger.value = currentLabel();
      trigger.setAttribute("readonly", "");
      document.removeEventListener("mousedown", onOutsideClick);
    }
    function onOutsideClick(e) {
      if (!wrap.contains(e.target)) close();
    }

    trigger.addEventListener("focus", () => { if (menu.hidden) open(); });
    trigger.addEventListener("mousedown", (e) => {
      // Toggle/open on direct click. Two distinct cases when the trigger
      // is ALREADY focused (focus event won't refire):
      //   - menu open  → close (second click = collapse)
      //   - menu closed → open (focus event won't fire to do it for us)
      if (document.activeElement === trigger) {
        if (!menu.hidden) {
          e.preventDefault();
          close();
        } else {
          open();
        }
      }
      // If not focused, the focus event after this click handles open().
    });
    trigger.addEventListener("input", () => applyFilter(trigger.value));
    trigger.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); close(); trigger.blur(); }
      if (e.key === "Enter") {
        const first = optionsContainer?.querySelector(".kf-select-option:not([hidden])");
        if (first) { e.preventDefault(); pick(first.getAttribute("data-value")); trigger.blur(); }
      }
      if (e.key === "ArrowDown") {
        const first = optionsContainer?.querySelector(".kf-select-option:not([hidden])");
        first?.focus();
        e.preventDefault();
      }
      if (e.key === "ArrowUp") {
        const visible = optionsContainer?.querySelectorAll(".kf-select-option:not([hidden])");
        const last = visible?.[visible.length - 1];
        last?.focus();
        e.preventDefault();
      }
    });
    selectEl.addEventListener("change", render);

    new MutationObserver(() => {
      trigger.disabled = selectEl.disabled;
      render();
    }).observe(selectEl, { attributes: true, attributeFilter: ["disabled"] });

    render();
    selectEl._kfRender = render;
  }

  function refreshSelect(selectEl) {
    if (selectEl && typeof selectEl._kfRender === "function") selectEl._kfRender();
  }

  // ===== DOM refs =====
  const tabBtns = document.querySelectorAll(".tab-btn");
  const tabContents = document.querySelectorAll(".tab-content");
  const modeBtns = document.querySelectorAll(".mode-btn");
  const generateBtn = document.getElementById("generate-btn");
  const subredditInput = document.getElementById("subreddit");
  const topicInput = document.getElementById("topic");
  // User's free-form intent — separate from the auto-scraped page context
  // that lives in #topic. Default empty; user types what they want to say.
  const userIntentInput = document.getElementById("user-intent");
  const loadingEl = document.getElementById("loading");
  const resultsEl = document.getElementById("results");
  const resultsList = document.getElementById("results-list");
  const clearResultsBtn = document.getElementById("clear-results-btn");
  const errorEl = document.getElementById("error");
  const darkToggle = document.getElementById("dark-mode-toggle");
  const iconSun = darkToggle?.querySelector(".icon-sun");
  const iconMoon = darkToggle?.querySelector(".icon-moon");
  const toastEl = document.getElementById("toast");

  const commentPicker = document.getElementById("comment-picker");
  const commentListEl = document.getElementById("comment-list");
  const commentClearBtn = document.getElementById("comment-clear-btn");
  const commentCountEl = document.getElementById("comment-count");
  const commentShowMore = document.getElementById("comment-show-more");
  // Auto-detected OP status (no manual toggle)
  let isUserOP = false;

  // Tone, persona, and bulk-mode dropdowns were removed in favor of
  // memory-driven inference (tone from sub profile) and crossPost for
  // multi-sub flows. The variables below are stubs so older callsites
  // keep working without per-call refactors.
  const toneSelect = null;
  const personaSelect = null;
  const bulkToggle = null;
  const bulkHint = null;
  const quickReactions = document.getElementById("quick-reactions");
  const personaSelectEl = document.getElementById("persona-select");
  const personaDescEl = document.getElementById("persona-desc");
  const personaStyleSelectEl = document.getElementById("persona-style-select");
  const personaStyleDescEl = document.getElementById("persona-style-desc");
  enhanceSelect(personaSelectEl);
  enhanceSelect(personaStyleSelectEl);

  // The picked persona drives both the voice (sent as personaId to the
  // generate handler) AND the style chip set shown below. Empty = none picked.
  let pickedPersonaId = "";
  const rulesWarning = document.getElementById("subreddit-rules-warning");
  const rulesText = document.getElementById("subreddit-rules-text");
  // regen/refine row removed — composer drives both flows.
  const regenRow = null;
  const regenBtn = null;
  const refineInput = null;
  const refineBtn = null;
  // PRO badge in the header — webmatrices auth gate already passed by
  // the time popup.js gets here, so this is purely cosmetic.
  const proBadge = document.getElementById("pro-badge");

  // ===== First-run onboarding =====
  // Shown once when the user has no saved AI provider AND hasn't dismissed.
  // The provider picker is sourced from the backend's PROVIDERS catalog
  // (modules/ai.js → aiGetCatalog), with Groq as default + recommended.
  // The key URL link + key placeholder swap per provider so the user can
  // jump straight to the right signup page.
  (async () => {
    // Check both legacy `apiKey` (old single-provider shape) AND new
    // `aiProviders` map. If either exists, skip onboarding — the user
    // already has something configured.
    const data = await chrome.storage.local.get(["apiKey", "aiProviders", "onboardingDone"]);
    const hasAnyProvider = !!data.apiKey ||
      (data.aiProviders && data.aiProviders.providers
        && Object.keys(data.aiProviders.providers).length > 0);
    if (hasAnyProvider || data.onboardingDone) return;

    const overlay = document.getElementById("onboarding-overlay");
    const providerSelect = document.getElementById("onboarding-provider");
    const keyInput = document.getElementById("onboarding-key");
    const keyLink = document.getElementById("onboarding-key-link");

    // Fetch the provider catalog so we render the same options the rest
    // of the UI uses (Settings tab → AI section). Falls back to a Groq-
    // only hard-coded list if the catalog message fails.
    let catalog = {};
    try {
      const res = await chrome.runtime.sendMessage({ type: "aiGetCatalog" });
      catalog = res?.catalog || {};
    } catch (_) { /* */ }
    const fallback = {
      groq: {
        id: "groq", name: "Groq", defaultModel: "llama-3.3-70b-versatile",
        keyHint: "gsk_...", keyUrl: "https://console.groq.com/keys",
      },
    };
    const providers = Object.keys(catalog).length ? catalog : fallback;

    // Order: Groq first (recommended), then the rest alphabetically by
    // name. Local-only providers (Ollama, LM Studio) go last because
    // they don't need a hosted-API key — different setup story.
    const remoteIds = Object.keys(providers)
      .filter((id) => !providers[id].localOnly && id !== "groq" && id !== "custom")
      .sort((a, b) => (providers[a].name || a).localeCompare(providers[b].name || b));
    const localIds = Object.keys(providers).filter((id) => providers[id].localOnly).sort();
    const ordered = ["groq", ...remoteIds, ...(providers.custom ? ["custom"] : []), ...localIds]
      .filter((id) => providers[id]);

    providerSelect.innerHTML = "";
    ordered.forEach((id) => {
      const def = providers[id];
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = id === "groq"
        ? `${def.name} (recommended, free tier)`
        : def.localOnly ? `${def.name} (local)` : def.name;
      providerSelect.appendChild(opt);
    });
    providerSelect.value = "groq";

    function syncProviderUI() {
      const def = providers[providerSelect.value];
      if (!def) return;
      keyInput.placeholder = def.keyHint || "API key";
      if (def.keyUrl) {
        keyLink.href = def.keyUrl;
        keyLink.textContent = def.keyUrl.replace(/^https?:\/\//, "");
        keyLink.parentElement.style.display = "";
      } else {
        keyLink.parentElement.style.display = "none";
      }
      // Local providers don't need a key — flip the input to optional.
      keyInput.disabled = !!def.localOnly;
      keyInput.placeholder = def.localOnly ? "Leave blank for local server" : (def.keyHint || "API key");
    }
    syncProviderUI();
    providerSelect.addEventListener("change", syncProviderUI);

    overlay.style.display = "flex";

    document.getElementById("onboarding-key-toggle").addEventListener("click", () => {
      keyInput.type = keyInput.type === "password" ? "text" : "password";
    });

    document.getElementById("onboarding-save").addEventListener("click", async () => {
      const id = providerSelect.value;
      const def = providers[id];
      const key = keyInput.value.trim();
      if (!def) return;
      if (!def.localOnly && !key) {
        showToast("Please paste your API key.");
        return;
      }
      try {
        // Save through the same backend handler the Settings tab uses —
        // single write path means we don't drift from the rest of the UI.
        const res = await chrome.runtime.sendMessage({
          type: "aiSaveProvider",
          id,
          key,
          model: def.defaultModel || "",
        });
        if (!res?.ok) {
          showToast(res?.error || "Could not save provider.");
          return;
        }
        await chrome.storage.local.set({ onboardingDone: true });
        overlay.style.display = "none";
        showToast(`${def.name} saved. You're ready to generate.`);
      } catch (e) {
        showToast("Save failed: " + (e?.message || e));
      }
    });

    document.getElementById("onboarding-skip").addEventListener("click", async () => {
      await chrome.storage.local.set({ onboardingDone: true });
      overlay.style.display = "none";
    });
  })();

  // Webmatrices auth gate already enforced Pro access at popup boot
  // (see the wmAuth block at the top of DOMContentLoaded). Anything
  // reaching this point is signed-in + paid, so we just show the PRO
  // badge for clarity. No local premium plumbing.
  if (proBadge) proBadge.style.display = "inline";

  const INITIAL_VISIBLE = 4;
  let currentMode = "titles";
  let isFullPostMode = false;
  let lastPageData = null;
  let selectedCommentIdx = "";
  // Tracks the last array of strings handed to displayResults so we can
  // re-render the results after a popup-state restore (see snapshotState
  // / restoreState below). Cleared when generating fresh results.
  let lastDisplayedResults = null;

  // ===== Popup-state persistence =====
  //
  // Chrome closes the popup whenever a tab opens — so clicking "Post to
  // Reddit" (or any external link) wipes the generated results, the picked
  // comment, the mode, etc. We sidestep that by snapshotting state to
  // chrome.storage.session right before any window.open call, and
  // restoring on the next popup boot.
  //
  // Stale snapshots are ignored after 30 minutes so users don't see
  // surprising "old" content if they reopen the popup tomorrow.
  const STATE_STORAGE_KEY = "kf_popup_session_state";
  const STATE_TTL_MS = 30 * 60 * 1000;

  // Normalise a Reddit post URL to its post-id-keyed path so /comments/
  // permalinks with different query strings or comment fragments are
  // treated as the same post. Subreddit listings collapse to /r/<sub>/.
  function postKeyForUrl(url) {
    if (!url) return "";
    try {
      const u = new URL(url);
      const m = u.pathname.match(/\/r\/[^/]+\/comments\/([a-z0-9]+)/i);
      if (m) return m[0]; // e.g. /r/saasdevelopers/comments/1tbzrvu
      const sub = u.pathname.match(/\/r\/[^/]+\/?/i);
      return sub ? sub[0] : u.pathname;
    } catch (_) { return url; }
  }

  async function snapshotState() {
    // Prefer session storage (auto-clears with the browser); fall back to
    // local if the runtime doesn't expose session.
    const store = chrome.storage.session || chrome.storage.local;
    try {
      let pageUrl = "";
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        pageUrl = tab?.url || "";
      } catch (_) {}
      await store.set({
        [STATE_STORAGE_KEY]: {
          ts: Date.now(),
          mode: currentMode,
          subreddit: subredditInput.value,
          topic: topicInput.value,
          userIntent: userIntentInput?.value || "",
          selectedCommentIdx,
          results: lastDisplayedResults,
          // Page identity — the snapshot is per-post. On restore we only
          // restore if the user reopens the popup on the same post; a
          // different post gets a fresh slate until they hit Reload.
          pageUrl,
          pageKey: postKeyForUrl(pageUrl),
          // Full lastPageData — including allComments — so the comment
          // picker repopulates without a fresh readPage. Strips DOM refs
          // implicitly (lastPageData is all plain data from content.js).
          pageData: lastPageData,
        }
      });
    } catch (_) { /* storage quota or unavailable — fail silent */ }
  }

  async function clearSnapshot() {
    const store = chrome.storage.session || chrome.storage.local;
    try { await store.remove(STATE_STORAGE_KEY); } catch (_) { /* */ }
  }

  async function restoreState() {
    const store = chrome.storage.session || chrome.storage.local;
    try {
      const got = await store.get(STATE_STORAGE_KEY);
      const snap = got[STATE_STORAGE_KEY];
      if (!snap || !snap.ts || Date.now() - snap.ts > STATE_TTL_MS) return;

      // Per-post snapshot: only restore if the current tab is on the same
      // post the snapshot was taken on. Different post (or no tab info) →
      // skip restore, let readPage repopulate from scratch.
      let currentUrl = "";
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        currentUrl = tab?.url || "";
      } catch (_) {}
      if (snap.pageKey && postKeyForUrl(currentUrl) !== snap.pageKey) {
        return;
      }

      // Set mode directly — the old "click the mode-bar button" path is
      // dead since the mode bar was removed. Without this, currentMode
      // stayed at the default ("titles") on restore and displayResults
      // rendered "Post to Reddit" buttons in place of Reply/Comment.
      if (snap.mode) {
        currentMode = snap.mode;
        if (snap.mode === "fullpost") isFullPostMode = true;
        try { updateQuickReactionsVisibility?.(); } catch (_) {}
        // Button label flows through updateUserIntentPlaceholder once
        // results are restored below.
      }
      if (snap.subreddit) subredditInput.value = snap.subreddit;
      if (snap.topic) topicInput.value = snap.topic;
      if (snap.userIntent && userIntentInput) userIntentInput.value = snap.userIntent;
      if (snap.selectedCommentIdx) selectedCommentIdx = snap.selectedCommentIdx;

      // Full lastPageData restore — drives the comments picker + post-
      // context buttons. Falls back to a minimal stub for older snapshots
      // that didn't persist pageData.
      if (snap.pageData) {
        lastPageData = snap.pageData;
        isUserOP = !!(snap.pageData.loggedInUser && snap.pageData.opUsername &&
                      snap.pageData.loggedInUser === snap.pageData.opUsername);
        renderCommentsFromPageData(snap.pageData);
      } else if (snap.hasPostTitle && !lastPageData) {
        lastPageData = { postTitle: "(restored)" };
      }

      if (Array.isArray(snap.results) && snap.results.length) {
        // displayResults rebuilds the cards (with click handlers) from the
        // raw strings — so restoring a snapshot is the same code path as a
        // fresh generation. It also updates the user-intent placeholder
        // to reflect the "you can refine now" state.
        displayResults(snap.results);
      } else {
        // Even without restored results, sync the placeholder so the
        // textarea matches whatever state we're in after restore.
        try { updateUserIntentPlaceholder(); } catch (_) {}
      }
    } catch (_) { /* corrupted snapshot — ignore */ }
  }

  /**
   * Wrap window.open so popup state is captured before the new tab opens
   * (and the popup gets closed by Chrome). All in-popup "Post to Reddit"
   * / "Where else to post" / settings links route through this.
   */
  async function openExternal(url, target) {
    await snapshotState();
    window.open(url, target || "_blank");
  }

  // Snapshot on natural popup close too — when the user clicks away or
  // switches tabs the popup goes hidden without firing openExternal, so
  // without this hook the state would be lost. visibilitychange fires
  // on hide; pagehide fires on actual teardown. Belt + braces.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) snapshotState().catch(() => {});
  });
  window.addEventListener("pagehide", () => { snapshotState().catch(() => {}); });

  // Force-clear the result snapshot. Called when the user hits Reload —
  // they want fresh context, the prior results no longer apply.
  function clearResultsAndSnapshot() {
    lastDisplayedResults = null;
    if (resultsList) resultsList.innerHTML = "";
    if (resultsEl) resultsEl.style.display = "none";
    // No prior results → textarea reverts to the fresh-gen placeholder.
    if (typeof updateUserIntentPlaceholder === "function") updateUserIntentPlaceholder();
    // Generate button flips back to "Generate" since there's nothing to refine.
    if (generateBtn) generateBtn.textContent = "Generate";
    // Reset the clear-button label so the next render starts neutral.
    if (clearResultsBtn) clearResultsBtn.textContent = "Clear drafts";
    clearSnapshot().catch(() => {});
  }

  // User-triggered clear: wipes the drafts on screen without calling the AI.
  // Cheaper than Regenerate when the user just wants to start fresh.
  clearResultsBtn?.addEventListener("click", () => {
    clearResultsAndSnapshot();
  });

  /**
   * Write a pending-paste record that background.js reads when the Reddit
   * submit tab finishes loading. background then injects the title/body
   * into the right fields and clears this key. 5-min TTL on the server side.
   */
  async function stashPendingPaste(payload) {
    const store = chrome.storage.session || chrome.storage.local;
    try {
      await store.set({
        kf_pending_paste: { ...payload, ts: Date.now() }
      });
    } catch (_) { /* storage full / unavailable — paste falls back to clipboard */ }
  }

  /**
   * If the active tab is already on `/r/<sub>/submit...` for the target
   * subreddit, fill THAT tab in place instead of opening a duplicate.
   * Returns true when handled inline; false otherwise so the caller can
   * fall back to opening a new tab.
   */
  async function tryFillCurrentSubmit(sub, payload) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url || !tab.id) return false;
      const submitRe = new RegExp(
        "^https://(www\\.|old\\.|new\\.|sh\\.)?reddit\\.com/r/" +
          sub.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&") +
          "/submit(?:[/?#]|$)",
        "i"
      );
      if (!submitRe.test(tab.url)) return false;
      const resp = await chrome.runtime.sendMessage({
        type: "fillCurrentSubmit",
        tabId: tab.id,
        payload
      });
      return !!resp?.success;
    } catch (_) {
      return false;
    }
  }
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

  // ===== Read Page =====
  // The header refresh button was removed in favor of the auto-aware
  // popup (chrome.tabs onActivated/onUpdated listeners re-run readPage
  // automatically). setReadPageState used to drive that button's
  // appearance — now a no-op kept for callsite back-compat. Stripping
  // the calls themselves would be churn for zero gain.
  function setReadPageState() { /* button removed; auto-aware */ }

  /**
   * Enable / disable mode buttons based on what's actually doable on the
   * current page. Rules:
   *   · Comment mode requires a discussion (allComments > 0) AND not on a
   *     submit page (where you're creating, not replying).
   *   · On a submit page, Titles + Post are the relevant choices.
   *   · Off-Reddit / subreddit listings: Titles + Post; Comment disabled.
   * If the active mode just became unavailable, auto-fall back to Post.
   */
  function applyModeAvailability(data) {
    const commentBtn = document.querySelector('[data-mode="comment"]');
    if (!commentBtn) return;

    const hasDiscussion = !!(data?.allComments && data.allComments.length > 0);
    const onSubmit = !!(data?.isSubmitPage || data?.isSubredditLanding);
    const commentAvailable = hasDiscussion && !onSubmit;

    if (commentAvailable) {
      commentBtn.disabled = false;
      commentBtn.style.opacity = "";
      commentBtn.style.pointerEvents = "";
      commentBtn.removeAttribute("title");
    } else {
      commentBtn.disabled = true;
      commentBtn.style.opacity = "0.4";
      commentBtn.style.pointerEvents = "none";
      commentBtn.title = onSubmit
        ? "On a submit page. Comment mode isn't applicable here."
        : "No comment thread on this page.";

      // Currently in Comment mode but it's no longer available — switch
      // to Post so the user isn't stuck staring at quick-reaction buttons
      // for nothing to reply to.
      if (currentMode === "comment") {
        const postBtn = document.querySelector('[data-mode="post"]');
        if (postBtn) {
          modeBtns.forEach((b) => b.classList.remove("active"));
          postBtn.classList.add("active");
          currentMode = "post";
          updateQuickReactionsVisibility?.();
        }
      }
    }
  }

  // Retry chain for Reddit's lazy comment hydration. The URL settles
  // before the comment shreddit elements are rendered into the DOM, so
  // a single readPage at popup-open / tab-change time often returns 0
  // comments. We silently re-scrape after a delay, up to 4 attempts,
  // backing off slightly each time. Cancelled when:
  //   - readPage is called again non-silently (user navigated / switched tab)
  //   - a retry succeeds (gets comments)
  //   - retry budget exhausted
  let _emptyCommentsRetryTimer = null;
  let _emptyCommentsRetryCount = 0;
  const EMPTY_RETRY_DELAYS_MS = [1200, 1800, 2500, 4000];

  function clearEmptyCommentsRetry() {
    if (_emptyCommentsRetryTimer) clearTimeout(_emptyCommentsRetryTimer);
    _emptyCommentsRetryTimer = null;
  }

  function maybeScheduleCommentsRetry(data) {
    // Only retry on real post pages — submit pages and subreddit landings
    // have no comments by design.
    const looksLikePostPage = data && data.postTitle && !data.isSubmitPage && !data.isSubredditLanding;
    const commentsMissing = !data?.allComments || data.allComments.length === 0;
    if (!looksLikePostPage || !commentsMissing) {
      _emptyCommentsRetryCount = 0;
      return;
    }
    if (_emptyCommentsRetryCount >= EMPTY_RETRY_DELAYS_MS.length) {
      _emptyCommentsRetryCount = 0;
      return;
    }
    const delay = EMPTY_RETRY_DELAYS_MS[_emptyCommentsRetryCount];
    _emptyCommentsRetryCount++;
    _emptyCommentsRetryTimer = setTimeout(() => {
      _emptyCommentsRetryTimer = null;
      readPage({ silent: true }).catch(() => { /* popup closing */ });
    }, delay);
  }

  async function readPage({ silent = false } = {}) {
    // Reload = fresh context. Toss the prior results + snapshot so the
    // user isn't staring at stale comments from the previous page after
    // navigating. Only this path clears — popup close alone preserves.
    // A silent retry (lazy-comment poll) skips the wipe so we don't blow
    // away the user's results while they're working.
    if (!silent) {
      clearResultsAndSnapshot();
      clearEmptyCommentsRetry();
      _emptyCommentsRetryCount = 0;
    }
    setReadPageState('reading', 'Reading page…');

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (!tab?.url || !tab.url.match(/^https?:\/\/(www\.|old\.|new\.|sh\.)?reddit\.com\//)) {
        setReadPageState('errored', 'Not a Reddit page');
        return;
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });

      const data = results?.[0]?.result;
      if (!data || (!data.topicContext && !data.isSubmitPage && !data.isSubredditLanding)) {
        setReadPageState('errored', 'Could not read page');
        return;
      }

      lastPageData = data;

      if (data.subreddit) subredditInput.value = data.subreddit;
      topicInput.value = data.topicContext;

      // ===== Submit/Create page OR bare subreddit landing — Full Post Mode =====
      // Same UI for both: the Post Now button independently detects the
      // tab URL and either fills in place (already on /submit/) or opens
      // /submit/ in a new tab (any other reddit URL).
      const inCreatePostContext = data.isSubmitPage || data.isSubredditLanding;
      if (inCreatePostContext) {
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
        // Button label is centralized — defers to updateUserIntentPlaceholder
        // so "Regenerate" sticks when results already exist on screen.
        try { updateUserIntentPlaceholder?.(); } catch (_) {}
        // Done — skip comment processing
        setReadPageState(
          'loaded',
          'Refresh',
          data.subreddit ? `r/${data.subreddit} · Full Post Mode` : 'Full Post Mode'
        );
        checkSubredditRules();
        updateQuickReactionsVisibility();
        refreshMemoryIndicator();
        renderContextCard(data);

        // Show the post-ideas suggester button on subreddit landings.
        // Hidden on actual post pages (different mode — replying, not posting).
        togglePostIdeasUI(true);

        return;
      }

      // Post / reply page — no post ideas needed.
      togglePostIdeasUI(false);

      // Reset fullpost mode when on a non-submit page
      if (isFullPostMode) {
        isFullPostMode = false;
        modeBtns.forEach((b) => {
          b.style.opacity = "";
          b.style.pointerEvents = "";
        });
        try { updateUserIntentPlaceholder?.(); } catch (_) {}
      }

      // Smart default mode based on page type. The user opened the popup on
      // a post or comment page, so they're almost certainly writing a reply,
      // not brainstorming titles. Switching to Comment mode means zero clicks
      // before they're in the right place. (The mode-bar is gone — we set
      // currentMode directly now.)
      if (data.isCommentPermalink || data.postTitle) {
        currentMode = "comment";
      }

      // Auto-detect OP: if logged-in user matches post author
      isUserOP = !!(data.loggedInUser && data.opUsername && data.loggedInUser === data.opUsername);

      renderCommentsFromPageData(data);

      // Comment mode only makes sense when there's actually a comment thread
      // on the page. On subreddit listings, submit pages, search results,
      // user profiles — there's nothing to reply to. Disable the Comment
      // mode button and auto-switch the active mode away from comment when
      // it's no longer applicable.
      applyModeAvailability(data);

      setReadPageState('loaded', 'Refresh', data.subreddit ? `r/${data.subreddit}` : 'Loaded');

      // Swap the subreddit input for the read-only context card (sub + post title).
      renderContextCard(data);

      // Touch thread memory so the sub's "last visited" timestamp updates
      // even if the user closes the popup without generating. Silent — we
      // never block readPage on this.
      if (data.threadId && data.threadPost) {
        chrome.runtime.sendMessage({
          type: "memoryTouchThread",
          threadId: data.threadId,
          post: data.threadPost,
        }).catch(() => {});
      }
      refreshThreadBadge(data.threadId);

      // Check subreddit rules
      checkSubredditRules();
      // Update quick reactions visibility
      updateQuickReactionsVisibility();
      // Refresh memory indicator if the sub changed via readPage
      refreshMemoryIndicator();

      // Lazy-comment retry: if we got a post but no comments, Reddit's
      // shreddit elements haven't hydrated yet — silently re-scrape.
      maybeScheduleCommentsRetry(data);
    } catch (err) {
      setReadPageState('errored', 'Error reading page');
    }
  }

  // Header refresh button removed — the popup is auto-aware now. It
  // re-reads on open, on tab activation, and when the active tab's URL
  // changes. See the listeners further below.
  // Context card swap: read-only display when readPage has page data,
  // input fallback when off-Reddit or page-read hasn't run.
  function renderContextCard(data) {
    const displayEl = document.getElementById("context-display");
    const inputEl   = document.getElementById("context-input");
    const subEl     = document.getElementById("context-sub");
    const titleEl   = document.getElementById("context-title");
    if (!displayEl || !inputEl) return;
    const sub = (data?.subreddit || "").replace(/^r\//, "");
    if (sub) {
      if (subEl) subEl.textContent = "r/" + sub;
      if (titleEl) titleEl.textContent = data?.postTitle || ((data?.isSubmitPage || data?.isSubredditLanding) ? "New post" : "");
      displayEl.style.display = "flex";
      inputEl.style.display = "none";
      // Keep the hidden input in sync so doGenerate still picks it up.
      if (subredditInput) subredditInput.value = sub;
    } else {
      displayEl.style.display = "none";
      inputEl.style.display = "flex";
    }
  }
  // Initial paint — no data yet means show the input.
  renderContextCard(null);

  // Auto-aware: re-run readPage when the user switches to a different
  // tab while the popup is open, OR when the active tab's URL changes
  // (Reddit SPA navigations fire onUpdated with changeInfo.url). Both
  // listeners are scoped to the popup's lifetime — they detach when the
  // popup closes. Guarded with try/catch so listener teardown during
  // popup close doesn't throw into the console.
  chrome.tabs?.onActivated?.addListener(async ({ tabId }) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.url) await readPage();
    } catch (_) { /* popup closing or tab gone */ }
  });
  chrome.tabs?.onUpdated?.addListener(async (tabId, changeInfo, tab) => {
    if (!changeInfo.url) return;       // only react when the URL actually changed
    if (!tab.active) return;           // only the active tab matters for popup state
    try { await readPage(); } catch (_) { /* popup closing */ }
  });

  // Topic-peek UI (collapsed-by-default page-context preview) was removed
  // when the popup gained the renderContextCard pattern. No JS or HTML
  // refs remain; the readPage flow now writes topicContext into the
  // hidden #topic textarea directly.

  // ===== Flavor state — derived from the picked persona at generate time =====
  // No toggle, no dropdown. Promote-kind personas signal promotion;
  // the stance chip the user clicks carries the promo style on it.
  // These vars are written when a style chip fires doGenerate so the
  // existing handleGenerate plumbing keeps working unchanged.
  // Flavor is now driven by the "Promote my thing" checkbox — independent
  // of which persona is picked. Any voice can promote when the box is
  // checked; the persona's `voice` field still owns register/slang/casing.
  let currentFlavor = "context";
  let currentPromoStyle = "subtle";
  let activeProject = null;       // resolved at generate time from inline picker or activeProjectId
  let activeRules = null;
  let rulesFetchedForSub = "";

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
  }

  // Rules fetch retained — used by the promote soft-block at generate time.
  async function refreshRulesIfNeeded() {
    const sub = (subredditInput.value || "").trim().replace(/^r\//, "");
    if (!sub) { activeRules = null; return; }
    if (sub === rulesFetchedForSub && activeRules) return;
    rulesFetchedForSub = sub;
    try {
      const res = await chrome.runtime.sendMessage({ type: "getSubredditRules", subreddit: sub });
      activeRules = res?.success ? res.rules : [];
    } catch (_) {
      activeRules = [];
    }
  }

  function rulesForbidPromotion() {
    return Array.isArray(activeRules) && activeRules.some((r) => r.forbidsPromotion);
  }

  async function checkPromoSoftBlock() {
    if (currentFlavor !== "promote") return true;
    if (currentPromoStyle === "direct" && rulesForbidPromotion()) {
      const ok = confirm(
        `r/${rulesFetchedForSub} has rules against self-promotion.\n\nPick a Subtle/Story stance to stay safe, or click OK to override (risk of removal/ban).`
      );
      return ok;
    }
    return true;
  }

  window.__kfGetActiveFlavor = () => ({
    flavor: currentFlavor,
    promoStyle: currentPromoStyle,
    projectId: activeProject?.id || "",
  });
  window.__kfPromoSoftBlock = checkPromoSoftBlock;

  // ===== Restore the popup's last snapshotted state =====
  // Runs after all DOM refs + listeners are wired but BEFORE the auto-read
  // block kicks off, so a fresh auto-read can still override stale state
  // (e.g. user navigated to a different Reddit page after closing popup).
  restoreState().catch(() => { /* swallow — first-run with no snapshot */ });

  // ===== Cross-popup-lifetime persistence =====
  //
  // Two things can run longer than a popup's lifetime:
  //   - generate (LLM call kicked off in background)
  //   - sub-study (memory "Update now")
  //
  // Both used to lose their result if the user closed the popup mid-flight,
  // since the popup's `await sendMessage` died with the popup. Background
  // now writes lifecycle state to chrome.storage.session:
  //   - kf_lastGen      → singleton { status, params, results?, viewedAt … }
  //   - kf_lastStudy    → KEYED-by-sub { [sub]: { status, … } }
  //   - kf_lastPostIdeas / kf_lastPersonas → singleton records
  //
  // On popup open we check kf_lastGen for a "done" result we haven't shown yet
  // and render it. Storage onChanged also fires while the popup is open, so
  // live results during a long gen also flow in.
  // Persistent op-lifecycle plumbing lives in modules/op-lifecycle.js.
  // Popup just supplies the per-op rendering callbacks; the module
  // handles read-record, stale detection, mark-viewed, etc.
  // (kfConsumeIfFresh + storage keys are imported at the top of this file.)

  // Tell background "the popup is open right now" so it won't fire
  // desktop notifications when results land. Port auto-disconnects when
  // the popup closes — background flips _popupOpen back to false.
  try { chrome.runtime.connect({ name: "kf_popup" }); } catch (_) { /* */ }

  // Thin per-op consumers — each one only describes how to render the
  // four lifecycle states. All read/check/stale/mark-viewed plumbing
  // lives in op-lifecycle.js.

  function consumeLastGen() {
    return kfConsumeIfFresh(LAST_GEN_KEY, {
      onRunning: () => {
        if (loadingEl) {
          loadingEl.style.display = "flex";
          if (resultsEl) resultsEl.style.display = "none";
          if (generateBtn) generateBtn.disabled = true;
        }
      },
      onStaleRunning: () => {
        if (loadingEl) loadingEl.style.display = "none";
        if (generateBtn) generateBtn.disabled = false;
        showError("Last generation didn't finish. Click Generate to retry.");
      },
      onDone: (rec) => {
        if (!Array.isArray(rec.results) || !rec.results.length) return;
        if (loadingEl) loadingEl.style.display = "none";
        if (generateBtn) {
          generateBtn.disabled = false;
          generateBtn.textContent = "Regenerate";
        }
        displayResults(rec.results);
      },
      onError: (rec) => {
        if (loadingEl) loadingEl.style.display = "none";
        if (generateBtn) generateBtn.disabled = false;
        showError(rec.error || "Generation failed.");
      },
    });
  }

  function consumeLastPostIdeas() {
    return kfConsumeIfFresh(LAST_IDEAS_KEY, {
      // Sub-scoped: only act when the record is for the sub we're on.
      onRunning: (rec) => {
        const cur = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();
        if (cur && rec.params?.subreddit && rec.params.subreddit.toLowerCase() !== cur) return;
        setPostIdeasFetching(true, "Finding ideas…");
      },
      onStaleRunning: () => {
        setPostIdeasFetching(false);
        showToast("Last idea fetch didn't finish. Click again to retry.");
      },
      onDone: (rec) => {
        const cur = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();
        if (cur && rec.params?.subreddit && rec.params.subreddit.toLowerCase() !== cur) return;
        setPostIdeasFetching(false);
        if (!Array.isArray(rec.ideas) || !rec.ideas.length) return;
        renderPostIdeas(rec.ideas);
      },
      onError: (rec) => {
        setPostIdeasFetching(false);
        showToast(rec.error || "Idea fetch failed.");
      },
    });
  }

  function consumeLastPersonas() {
    return kfConsumeIfFresh(LAST_PERSONAS_KEY, {
      onRunning: () => {
        const btn = document.getElementById("persona-quick-gen-btn");
        if (btn) { btn.disabled = true; btn.textContent = "generating…"; }
      },
      onStaleRunning: () => {
        const btn = document.getElementById("persona-quick-gen-btn");
        if (btn) { btn.disabled = false; btn.textContent = "quick generate persona"; }
        showToast("Last persona generation didn't finish. Click to retry.");
      },
      onDone: (rec) => {
        const btn = document.getElementById("persona-quick-gen-btn");
        if (btn) { btn.disabled = false; btn.textContent = "quick generate persona"; }
        if (Array.isArray(rec.personas) && rec.personas.length) {
          // Server-side save already happened. Pick the first one (BEST
          // tier per suggester ordering) and re-render the dropdown.
          pickedPersonaId = rec.personas[0].id;
          const subParam = rec.params?.subreddit;
          showToast(`Generated ${rec.personas.length} persona${rec.personas.length === 1 ? "" : "s"}${subParam ? " for r/" + subParam : ""}`);
          renderPersonaChips();
        }
      },
      onError: (rec) => {
        const btn = document.getElementById("persona-quick-gen-btn");
        if (btn) { btn.disabled = false; btn.textContent = "quick generate persona"; }
        showToast(rec.error || "Persona generation failed.");
      },
    });
  }

  consumeLastGen();
  consumeLastPostIdeas();
  consumeLastPersonas();
  // Keyed-op sweep: clear any per-sub study records left behind by a
  // crashed worker (browser closed mid-study, extension reloaded).
  // The lifecycle module handles the threshold logic; we just kick it.
  kfClearAllStaleKeyed(LAST_STUDY_KEY).catch(() => {});

  // Live updates: when background flips kf_lastGen from "running" → "done"
  // while the popup IS open, the listener fires and we render immediately.
  // Same path for subProfiles changes so the sub-memory "Updating…"
  // indicator clears the moment the study completes.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== "session" && area !== "local") return;
    if (changes[LAST_GEN_KEY])       consumeLastGen();
    if (changes[LAST_IDEAS_KEY])     consumeLastPostIdeas();
    if (changes[LAST_PERSONAS_KEY])  consumeLastPersonas();
    // kf_lastStudy + subProfiles both feed the sub-memory cards. Either
    // change → re-render so Update now → Updating… → done transitions
    // update without the user clicking refresh.
    if (changes[LAST_STUDY_KEY] || changes.subProfiles) {
      try { renderSubMemoryCards?.(); } catch (_) {}
    }
  });

  // ===== Improvement #3: Auto-read on popup open with non-Reddit state =====
  (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.url && tab.url.match(/^https?:\/\/(www\.|old\.|new\.|sh\.)?reddit\.com\//)) {
        // Pre-fill BOTH subreddit inputs from the URL before the full
        // page read runs, so the Plan tab is usable immediately even on
        // pages where readPage doesn't dig deep (subreddit listings,
        // submit pages, search results). The deeper read may overwrite
        // these with the same value later — harmless.
        prefillSubredditsFromUrl(tab.url);
        readPage();
      } else {
        setReadPageState('not-reddit', 'Not on Reddit', 'Open a Reddit page first');
      }
    } catch (_) {}
  })();

  /**
   * Extract the subreddit slug from a Reddit URL (works for old/new/shreddit
   * and any path under /r/<sub>/...) and populate the Generate + Plan tab
   * inputs. Idempotent — only writes when the field is empty so it doesn't
   * clobber a user-typed value.
   */
  function prefillSubredditsFromUrl(url) {
    const match = url.match(/\/r\/([A-Za-z0-9_]+)\b/);
    if (!match) return;
    const sub = match[1];
    if (subredditInput && !subredditInput.value) subredditInput.value = sub;
  }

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

  // Render the comments list from a scraped/restored lastPageData. Used by
  // readPage (fresh data) AND restoreState (data from a prior snapshot)
  // so both paths produce the same comment-picker UI.
  function renderCommentsFromPageData(data) {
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
      commentPicker.style.display = "none";
      commentCountEl.textContent = "0";
      commentListEl.innerHTML = "";
      commentShowMore.style.display = "none";
    }
  }

  // ===== Create Comment Card =====
  function createCommentCard(c, i) {
    const item = document.createElement("div");
    item.className = "comment-item";
    item.dataset.idx = i.toString();
    // Depth-aware indent. Cap at 5 levels then flatten so deeply-nested
    // replies don't disappear off the right edge of the popup.
    const depth = Math.min(5, Math.max(0, c.depth || 0));
    if (depth > 0) {
      item.dataset.depth = String(depth);
      item.style.marginLeft = (depth * 12) + "px";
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

      if (btn.dataset.tab === "history") renderSubMemoryCards();
      if (btn.dataset.tab === "settings") loadSettingsTab();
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

  // Auto-pick persona by sub. Each persona is tied to exactly one sub via
  // `p.sub` (set when the suggester mined it from that sub). The first
  // persona matching the current sub gets auto-selected; otherwise none.
  async function pickPersonaForSub(sub) {
    if (!sub) return null;
    const key = String(sub).replace(/^r\//, "").toLowerCase();
    const personas = await loadPersonas();
    const matches = personas.filter((p) => String(p.sub || "").toLowerCase() === key);
    if (matches.length === 0) return null;
    matches.sort((a, b) => (b.id > a.id ? 1 : -1));
    return matches[0];
  }

  // populatePersonaSelect kept as a no-op for legacy callers (persona
  // save/delete handlers still call it). Functions like a stub.
  function populatePersonaSelect() { /* no-op */ }

  // ===== Feature #8: Quick Reactions =====
  function updateQuickReactionsVisibility() {
    // Personas drive voice for any mode — comment uses reply-stances,
    // fullpost uses pitch-angles for promote-kind personas. Both benefit
    // from a chosen voice, so we expose the picker in both modes.
    const showPersonas = currentMode === "comment" || currentMode === "fullpost";
    quickReactions.style.display = showPersonas ? "block" : "none";
    // Comments picker is only useful in Comment mode — hide it in Titles/Post
    // so those modes don't show irrelevant info. Comments are still scraped
    // and stored on lastPageData for when the user switches into Comment mode.
    if (commentPicker) {
      const wantPicker = currentMode === "comment" && lastPageData?.allComments?.length > 0;
      commentPicker.style.display = wantPicker ? "block" : "none";
    }
  }

  // ===== Persona + style chip rendering =====
  // Persona chips list saved personas + a Default. Promote-kind chips
  // get a 🎯 marker. Picking one re-renders the style row, and reveals
  // an inline project picker when the picked persona is kind=promote.
  // Clicking a style chip is the "generate this stance" action.
  const personaProjectRow    = document.getElementById("persona-project-row");
  const personaProjectPicker = document.getElementById("persona-project-picker");
  enhanceSelect(personaProjectPicker);
  // Per-generation project override; falls back to activeProjectId in storage.
  let personaProjectOverride = "";

  // Toggle state for the "+ other personas" button. When false (default),
  // the dropdown shows ONLY personas tied to the current sub. When true,
  // it shows every saved persona regardless of sub.
  let _showOtherPersonas = false;

  async function renderPersonaChips() {
    if (!personaSelectEl) return;
    const personas = await loadPersonas();

    const currentSub = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();

    // Filter by current sub by default. The "+ other personas" button
    // expands to show personas from other subs as a second group.
    // Personas no longer have a `kind` — they're all voices. Whether to
    // promote is a separate toggle (see the "Promote my thing" checkbox).
    const subMatches  = currentSub ? personas.filter((p) => String(p.sub || "").toLowerCase() === currentSub) : [];
    const otherSubs   = personas.filter((p) => !currentSub || String(p.sub || "").toLowerCase() !== currentSub);

    const primary  = subMatches;
    const expanded = _showOtherPersonas ? otherSubs : [];
    const all = [...primary, ...expanded];

    // Auto-pick the first sub-matched persona on first render.
    if (!pickedPersonaId && primary.length) {
      pickedPersonaId = primary[0].id;
    }

    personaSelectEl.innerHTML = "";

    if (primary.length) {
      const grp = document.createElement("optgroup");
      grp.label = currentSub ? `r/${currentSub}` : "All";
      for (const p of primary) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name;
        grp.appendChild(opt);
      }
      personaSelectEl.appendChild(grp);
    }

    if (_showOtherPersonas && expanded.length) {
      const grp = document.createElement("optgroup");
      grp.label = "Other subs";
      for (const p of expanded) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name + " · r/" + p.sub;
        grp.appendChild(opt);
      }
      personaSelectEl.appendChild(grp);
    }

    // Placeholder reflects what's filtered.
    let placeholder;
    if (all.length === 0) {
      placeholder = primary.length === 0 && otherSubs.length > 0
        ? `No personas for r/${currentSub}. Click "+ other personas"`
        : "No personas yet. Try Suggest.";
    } else {
      placeholder = `Select persona (${all.length})`;
    }
    personaSelectEl.setAttribute("data-placeholder", placeholder);

    // Toggle button visibility — only show when there are personas from
    // other subs to reveal.
    const showOthersBtn = document.getElementById("persona-show-others");
    if (showOthersBtn) {
      showOthersBtn.style.display = otherSubs.length > 0 ? "" : "none";
      showOthersBtn.textContent = _showOtherPersonas
        ? `− hide other personas (${otherSubs.length})`
        : `+ other personas (${otherSubs.length})`;
    }

    // Count badge in the field-label above the dropdown — counts only the
    // current visible set so it matches what the user sees.
    const countBadge = document.getElementById("persona-count-badge");
    if (countBadge) countBadge.textContent = String(all.length);

    // "quick generate persona" — only surface when the user has zero
    // personas for the CURRENT sub. As soon as one exists (or they
    // expand "+ other personas"), the link disappears.
    const quickGenBtn = document.getElementById("persona-quick-gen-btn");
    if (quickGenBtn) {
      quickGenBtn.style.display = (currentSub && primary.length === 0) ? "" : "none";
    }

    if (pickedPersonaId && all.some((p) => p.id === pickedPersonaId)) {
      personaSelectEl.value = pickedPersonaId;
    } else {
      // No picked persona → show placeholder via selectedIndex = -1.
      personaSelectEl.selectedIndex = -1;
      pickedPersonaId = "";
    }
    refreshSelect(personaSelectEl);

    // Persona = samples now. The "description" field that used to live here
    // was the failure surface (it bled fake backstories into prompts), so
    // we surface a sample-count preview instead. Falls back to legacy
    // description for any persona that somehow survived migration.
    if (personaDescEl) {
      if (pickedPersonaId) {
        const picked = personas.find((p) => p.id === pickedPersonaId);
        if (picked?.samples?.length) {
          const n = picked.samples.length;
          const firstSample = String(picked.samples[0] || "").slice(0, 80);
          personaDescEl.textContent = `${n} sample${n === 1 ? "" : "s"} · "${firstSample}${firstSample.length === 80 ? "…" : ""}"`;
        } else {
          personaDescEl.textContent = picked?.description || "";
        }
      } else {
        personaDescEl.textContent = "";
      }
    }

    await syncProjectPickerVisibility();
    renderStyleChips();
  }

  personaSelectEl?.addEventListener("change", () => {
    pickedPersonaId = personaSelectEl.value;
    personaProjectOverride = "";
    renderPersonaChips();
  });

  // "+ other personas" toggle — expands the dropdown to include personas
  // tied to OTHER subs (anything not matching the current subreddit).
  // Default state is hidden so the picker stays tight to context.
  document.getElementById("persona-show-others")?.addEventListener("click", () => {
    _showOtherPersonas = !_showOtherPersonas;
    renderPersonaChips();
  });

  // "quick generate persona" — one-click path from zero-personas state.
  // Sends the personasQuickGenerate message which runs the suggester AND
  // saves personas server-side; that way closing the popup mid-flight
  // still results in saved personas. Popup auto-selects the first one
  // when the kf_lastPersonas lifecycle record lands.
  document.getElementById("persona-quick-gen-btn")?.addEventListener("click", async () => {
    const btn = document.getElementById("persona-quick-gen-btn");
    const sub = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();
    if (!sub) {
      showToast("Open a subreddit first.");
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = "generating…";
    }
    try {
      const currentPost = lastPageData?.allComments?.length
        ? {
            sub: lastPageData.subreddit || sub,
            title: lastPageData.postTitle || "",
            comments: lastPageData.allComments.slice(0, 10),
          }
        : null;
      const res = await chrome.runtime.sendMessage({
        type: "personasQuickGenerate",
        currentSub: sub,
        currentPost,
      });
      // Save + auto-select happens inside the lifecycle consumer below
      // (consumeLastPersonasIfFresh). If the popup is still open when
      // this returns, that consumer fires off the storage.onChanged
      // event the background just wrote. If the popup closed before the
      // suggester finished, the consumer fires on next open.
      if (!res?.ok) {
        showToast(res?.error || "Couldn't generate personas.");
      }
    } catch (e) {
      // Popup probably closed before sendMessage resolved — the lifecycle
      // record will still be written background-side, so reopen will pick it up.
      console.warn("[quick-persona] sendMessage threw:", e?.message || e);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "quick generate persona";
      }
    }
  });

  // Sync the project + promo-style pickers' visibility from the
  // "Promote my thing" checkbox state. Persona's no longer have a kind —
  // pitching is driven by the checkbox, not by which persona is picked.
  // Also populates the project list each time the toggle goes on so
  // newly-added projects from Settings show up immediately.
  async function syncProjectPickerVisibility() {
    const promoteOptions = document.getElementById("promote-options");
    if (!promoteOptions) return;
    const promoting = currentFlavor === "promote";
    promoteOptions.style.display = promoting ? "" : "none";
    if (!promoting) return;

    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    const ids = Object.keys(projects).sort((a, b) =>
      (projects[b].updatedAt || 0) - (projects[a].updatedAt || 0)
    );
    // Project count badge under the "Project" label.
    const projectCountBadge = document.getElementById("project-count-badge");
    if (projectCountBadge) projectCountBadge.textContent = String(ids.length);
    if (personaProjectPicker) {
      personaProjectPicker.innerHTML = "";
      if (ids.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No projects. Add one in Settings →";
        personaProjectPicker.appendChild(opt);
      } else {
        ids.forEach((id) => {
          const opt = document.createElement("option");
          opt.value = id;
          opt.textContent = projects[id].name || projects[id].pitch || "(unnamed)";
          personaProjectPicker.appendChild(opt);
        });
      }
      personaProjectPicker.value = personaProjectOverride
        || (activeProjectId && projects[activeProjectId] ? activeProjectId : (ids[0] || ""));
      refreshSelect(personaProjectPicker);
    }

    // Sync the promo-style select to the currently-cached style.
    const promoStyleSel = document.getElementById("promo-style-select");
    if (promoStyleSel && promoStyleSel.value !== currentPromoStyle) {
      promoStyleSel.value = currentPromoStyle;
      refreshSelect(promoStyleSel);
    }
  }

  personaProjectPicker?.addEventListener("change", () => {
    personaProjectOverride = personaProjectPicker.value || "";
  });

  // Cached lookup of the picked persona's styles, indexed by option value
  // so the change handler can resolve from a dropdown pick without
  // re-reading storage on every change.
  let _stylesByIndex = [];

  function renderStyleChips() {
    if (!personaStyleSelectEl) return;
    _stylesByIndex = [];
    personaStyleSelectEl.innerHTML = "";
    if (personaStyleDescEl) personaStyleDescEl.textContent = "";
    // Stance label + dropdown disappear in lockstep — both belong to the
    // same logical row, both hide when no persona is picked.
    const stanceLabelRow = document.getElementById("persona-stance-label-row");
    const stanceCountBadge = document.getElementById("persona-stance-count-badge");
    if (stanceLabelRow) stanceLabelRow.style.display = pickedPersonaId ? "" : "none";
    const wrap = personaStyleSelectEl.closest(".kf-select-wrap");
    if (wrap) wrap.style.display = pickedPersonaId ? "" : "none";
    if (!pickedPersonaId) return;

    loadPersonas().then((personas) => {
      const persona = personas.find((p) => p.id === pickedPersonaId);
      if (!persona) return;
      // New-shape personas (samples-only) don't have per-persona stance
      // directives — voice transfers via imitation of the sample comments,
      // and the intent (react / ask / promote) is now a global control,
      // not a per-persona one. Hide the stance picker entirely for these.
      // The legacy per-persona styles array is no longer produced or
      // consumed; this branch only ever fires now.
      if (!Array.isArray(persona.styles) || persona.styles.length === 0) {
        if (stanceLabelRow) stanceLabelRow.style.display = "none";
        if (wrap) wrap.style.display = "none";
        if (personaStyleDescEl) personaStyleDescEl.textContent = "";
        if (stanceCountBadge) stanceCountBadge.textContent = "";
        return;
      }
      _stylesByIndex = persona.styles;
      if (stanceCountBadge) stanceCountBadge.textContent = String(persona.styles.length);
      // Only real stances go in the option set. The "Pick a stance…" hint is
      // surfaced by the kf-select trigger's placeholder attribute (set via
      // data-placeholder on the underlying select), not as a clickable
      // option — picking a placeholder would fire generation on stance 0.
      persona.styles.forEach((s, i) => {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = s.name || `Stance ${i + 1}`;
        personaStyleSelectEl.appendChild(opt);
      });
      // Force unselected state so the trigger shows the placeholder text
      // rather than auto-selecting the first option.
      personaStyleSelectEl.selectedIndex = -1;
      refreshSelect(personaStyleSelectEl);
    });
  }

  // Change handler — selecting a mood IS the trigger (preserves the prior
  // chip-click behavior; just dropdown UI instead of buttons). Explicitly
  // reject empty/missing values: Number("") evaluates to 0 (NOT NaN), so
  // without the early-out a stale placeholder pick would fire stance 0.
  // Mood select — STORE the stance only; do NOT auto-generate. The user
  // explicitly hits Generate when they're ready. Earlier this handler
  // fired doGenerate() on change which surprised the user (touched the
  // dropdown → cooking started).
  // Stance/mood select — pure voice steer. No flavor logic here anymore
  // (the "Promote my thing" checkbox owns flavor independently of stance).
  personaStyleSelectEl?.addEventListener("change", () => {
    const rawValue = personaStyleSelectEl.value;
    if (rawValue === "" || rawValue == null) return;
    const idx = Number(rawValue);
    if (!Number.isFinite(idx) || idx < 0 || idx >= _stylesByIndex.length) return;
    const s = _stylesByIndex[idx];
    if (!s) return;
    selectedReaction = s.directive || "";
    if (personaStyleDescEl) personaStyleDescEl.textContent = s.directive || "";
  });

  // "Promote my thing" checkbox — toggles flavor. When ON, resolve the
  // active project from the inline picker (or activeProjectId fallback)
  // and fetch rules for the soft-block check at generate time.
  const promoteCheckbox = document.getElementById("promote-checkbox");
  const promoStyleSelect = document.getElementById("promo-style-select");
  if (promoStyleSelect) enhanceSelect(promoStyleSelect);

  async function resolveActiveProjectFromPicker() {
    const resolvedProjectId = personaProjectOverride
      || (await chrome.storage.local.get("activeProjectId")).activeProjectId
      || "";
    const { projects = {} } = await chrome.storage.local.get("projects");
    if (!resolvedProjectId || !projects[resolvedProjectId]) {
      showToast("Add a project in Settings before promoting");
      return null;
    }
    return projects[resolvedProjectId];
  }

  promoteCheckbox?.addEventListener("change", async () => {
    if (promoteCheckbox.checked) {
      currentFlavor = "promote";
      activeProject = await resolveActiveProjectFromPicker();
      if (!activeProject) {
        // Couldn't resolve — undo the toggle to keep state honest.
        promoteCheckbox.checked = false;
        currentFlavor = "context";
        return;
      }
      await refreshRulesIfNeeded();
    } else {
      currentFlavor = "context";
      activeProject = null;
    }
    await syncProjectPickerVisibility();
  });

  promoStyleSelect?.addEventListener("change", () => {
    const v = promoStyleSelect.value;
    if (v === "subtle" || v === "story" || v === "direct" || v === "question") {
      currentPromoStyle = v;
    }
  });

  renderPersonaChips();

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

    // Tone presets were tied to the removed tone dropdown — sub memory
    // carries community tone now, so the preset.tone is ignored.
    updateQuickReactionsVisibility();
    showToast("r/" + sub + ": auto-set to " + preset.mode.charAt(0).toUpperCase() + preset.mode.slice(1) + " mode");
  }

  // Reset preset tracking on manual mode/tone change
  modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => { lastAppliedPreset = ""; });
  });

  subredditInput?.addEventListener("input", () => {
    checkSubredditRules();
    const sub = subredditInput.value.trim().replace(/^r\//, "");
    if (sub) applySubredditPreset(sub);
    refreshMemoryIndicator();
    // Reset persona selection so the auto-pick re-runs for the new sub.
    pickedPersonaId = "";
    renderPersonaChips();
  });

  // Memory indicator removed from the UI — the underlying memory
  // system (distillation, sub-profile, prompt injection) still
  // runs server-side; we just no longer expose it to the user.
  function refreshMemoryIndicator() { /* no-op — indicator removed */ }
  function refreshThreadBadge() { /* no-op — indicator removed */ }

  // ===== Post ideas suggester (subreddit landing only) =====
  // Shows a "💡 Get post ideas" button on subreddit pages. Click → LLM
  // returns 5 hooks; clicking a hook fills the topic textarea. Cached
  // per sub server-side for 15 min so refresh is cheap.
  const postIdeasRow = document.getElementById("post-ideas-row");
  const postIdeasBtn = document.getElementById("post-ideas-btn");
  const postIdeasRefreshBtn = document.getElementById("post-ideas-refresh-btn");
  const postIdeasCollapseBtn = document.getElementById("post-ideas-collapse-btn");
  const postIdeasClearBtn = document.getElementById("post-ideas-clear-btn");
  const postIdeasList = document.getElementById("post-ideas-list");

  // Collapse state for the ideas list. Defaults to expanded — the user
  // explicitly clicked Get post ideas, so showing the cards is the
  // natural follow-up. The toggle is for users who've seen them and
  // want to free vertical space while they compose.
  let _postIdeasCollapsed = false;

  function applyPostIdeasCollapseState() {
    if (!postIdeasList) return;
    const hasCards = postIdeasList.children.length > 0;
    if (!hasCards) {
      if (postIdeasCollapseBtn) postIdeasCollapseBtn.style.display = "none";
      return;
    }
    if (postIdeasCollapseBtn) {
      postIdeasCollapseBtn.style.display = "";
      postIdeasCollapseBtn.textContent = _postIdeasCollapsed ? "▸" : "▾";
      postIdeasCollapseBtn.title = _postIdeasCollapsed ? "Show ideas" : "Hide ideas";
    }
    postIdeasList.style.display = _postIdeasCollapsed ? "none" : "";
  }

  function togglePostIdeasUI(show) {
    if (!postIdeasRow) return;
    postIdeasRow.style.display = show ? "" : "none";
    if (!show) {
      // Hide the list too when leaving subreddit-landing context.
      if (postIdeasList) {
        postIdeasList.style.display = "none";
        postIdeasList.innerHTML = "";
      }
      if (postIdeasRefreshBtn) postIdeasRefreshBtn.style.display = "none";
      if (postIdeasCollapseBtn) postIdeasCollapseBtn.style.display = "none";
      if (postIdeasClearBtn) postIdeasClearBtn.style.display = "none";
      return;
    }
    // Entering subreddit-landing mode — if the backend already cached
    // ideas for this sub (from a prior fetch we may have closed during),
    // render them now without an LLM call. Silent on miss.
    autoRenderCachedPostIdeas();
  }

  postIdeasCollapseBtn?.addEventListener("click", () => {
    _postIdeasCollapsed = !_postIdeasCollapsed;
    applyPostIdeasCollapseState();
  });

  async function autoRenderCachedPostIdeas() {
    try {
      const sub = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();
      if (!sub) return;
      const { postIdeasCache = {} } = await chrome.storage.local.get("postIdeasCache");
      const hit = postIdeasCache[sub];
      const fresh = hit && hit.ts && (Date.now() - hit.ts) < 30 * 60 * 1000;
      if (fresh && Array.isArray(hit.ideas) && hit.ideas.length) {
        renderPostIdeas(hit.ideas);
      }
    } catch (_) { /* best effort */ }
  }

  function renderPostIdeas(ideas) {
    if (!postIdeasList) return;
    postIdeasList.innerHTML = "";
    if (!Array.isArray(ideas) || ideas.length === 0) {
      postIdeasList.style.display = "none";
      return;
    }
    ideas.forEach((idea) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "post-idea-card";

      const title = document.createElement("div");
      title.className = "post-idea-title";
      title.textContent = idea.title || "";
      card.appendChild(title);

      if (idea.angle) {
        const angle = document.createElement("div");
        angle.className = "post-idea-angle";
        angle.textContent = idea.angle;
        card.appendChild(angle);
      }

      card.addEventListener("click", () => {
        // Click an idea → seed the visible user-intent textarea with
        // BOTH the title and the angle. The title alone is too thin
        // for the LLM to anchor a post around; the angle carries the
        // actual hook (numbers, structure, what to mention). Joined
        // with a blank line so it reads naturally and the LLM treats
        // them as title + body intent.
        if (userIntentInput) {
          const title = (idea.title || "").trim();
          const angle = (idea.angle || "").trim();
          userIntentInput.value = angle ? `${title}\n\n${angle}` : title;
          userIntentInput.focus();
          userIntentInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });

      postIdeasList.appendChild(card);
    });
    if (postIdeasRefreshBtn) postIdeasRefreshBtn.style.display = "";
    if (postIdeasClearBtn) postIdeasClearBtn.style.display = "";
    // A fresh render means the user just got results — auto-expand so
    // they see the ideas. Sync visibility + collapse-button state.
    _postIdeasCollapsed = false;
    applyPostIdeasCollapseState();
  }

  // User-triggered clear: nukes the ideas on screen, drops the per-sub
  // cache so the next "Get post ideas" actually re-fetches instead of
  // serving the same 5 hooks back. Does not call the AI.
  postIdeasClearBtn?.addEventListener("click", async () => {
    if (postIdeasList) {
      postIdeasList.innerHTML = "";
      postIdeasList.style.display = "none";
    }
    if (postIdeasRefreshBtn) postIdeasRefreshBtn.style.display = "none";
    if (postIdeasCollapseBtn) postIdeasCollapseBtn.style.display = "none";
    if (postIdeasClearBtn) postIdeasClearBtn.style.display = "none";
    // Cache key is lowercased on write (modules/generate.js) and on
    // autoRender lookup. Match that here or the entry survives the clear
    // and re-renders on the next popup open.
    const sub = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase();
    if (!sub) return;
    try {
      const { postIdeasCache = {} } = await chrome.storage.local.get("postIdeasCache");
      if (postIdeasCache[sub]) {
        delete postIdeasCache[sub];
        await chrome.storage.local.set({ postIdeasCache });
      }
    } catch (_) { /* storage unavailable; the on-screen clear already happened */ }
  });

  function setPostIdeasFetching(isFetching, label) {
    if (postIdeasBtn) {
      postIdeasBtn.disabled = isFetching;
      postIdeasBtn.textContent = isFetching ? (label || "Finding ideas…") : "💡 Get post ideas";
    }
    if (postIdeasRefreshBtn) postIdeasRefreshBtn.disabled = isFetching;
  }

  async function fetchPostIdeas({ force = false } = {}) {
    const sub = (subredditInput?.value || "").trim().replace(/^r\//, "");
    if (!sub) {
      showToast("No subreddit detected.");
      return;
    }
    // Guard against duplicate clicks while a fetch is still in flight —
    // the LLM call is expensive and re-firing it on top of itself wastes
    // tokens. The button's disabled flag IS the in-flight signal.
    if (postIdeasBtn?.disabled) return;
    setPostIdeasFetching(true, force ? "Refreshing…" : "Finding ideas…");
    try {
      const res = await chrome.runtime.sendMessage({
        type: "postIdeas",
        subreddit: sub,
        force,
      });
      if (!res?.ok) {
        showToast(res?.error || "Couldn't get ideas.");
        return;
      }
      renderPostIdeas(res.ideas);
    } catch (e) {
      showToast("Idea fetch failed: " + (e?.message || e));
    } finally {
      setPostIdeasFetching(false);
    }
  }

  postIdeasBtn?.addEventListener("click", () => fetchPostIdeas({ force: false }));
  postIdeasRefreshBtn?.addEventListener("click", () => fetchPostIdeas({ force: true }));

  // ===== Generate =====
  // The same button does both fresh-generate and refine-existing. After
  // the first generation the textarea doubles as a refinement steer:
  // if the user types in it AND we have prior results, the click runs
  // a refinement pass (prior output + new instruction → revised result).
  // Empty textarea after first gen = re-roll with the same params.
  generateBtn?.addEventListener("click", () => {
    const haveResults = Array.isArray(lastDisplayedResults) && lastDisplayedResults.length > 0;
    const intent = (userIntentInput?.value || "").trim();
    if (haveResults && intent) {
      doGenerate(intent);
    } else {
      doGenerate();
    }
  });

  // After a successful generation lands, the textarea becomes the
  // refinement steer for the next click + the button label flips to
  // "Regenerate". Single helper so every callsite that touches popup
  // state (readPage, displayResults, restoreState, clearResults) gets
  // a consistent UI without each one having to know all the rules.
  function updateUserIntentPlaceholder() {
    const haveResults = Array.isArray(lastDisplayedResults) && lastDisplayedResults.length > 0;
    if (userIntentInput) {
      userIntentInput.placeholder = haveResults
        ? "Add refinement (e.g. make it shorter, more snarky) or leave empty to re-roll"
        : "Your idea / angle / hot take (optional, leave empty to let the AI infer)";
    }
    if (generateBtn) {
      // "Regenerate" once we have results, regardless of mode. Without
      // results, fullpost mode wants "Generate Full Post"; everything
      // else just "Generate". readPage used to force the fullpost label
      // unconditionally, clobbering the post-result "Regenerate" — this
      // helper keeps them in sync.
      if (haveResults) generateBtn.textContent = "Regenerate";
      else if (isFullPostMode) generateBtn.textContent = "Generate Full Post";
      else generateBtn.textContent = "Generate";
    }
  }

  async function doGenerate(refinement) {
    const subreddit = subredditInput.value.trim();
    const pageContext = topicInput.value.trim();
    const userIntent = (userIntentInput?.value || "").trim();

    if (!subreddit) { showError("Please enter a subreddit."); return; }
    if (!pageContext && !userIntent) {
      showError("Type your idea or load a Reddit page for context.");
      return;
    }
    // Persona is required — voice authority comes from there. UI-level
    // guard avoids the round-trip; the backend enforces this too.
    if (!pickedPersonaId) {
      showError("Pick a persona first. That's the voice for the generation.");
      return;
    }
    // The legacy stance / mood picker is gone — voice transfers via the
    // persona's sample comments now, not via a per-persona directive. Any
    // mood the user wants to convey can be typed into the user-intent
    // textarea below ("make it skeptical", "be funnier"). Nothing to gate.
    const stanceRequired = false;

    // Compose the topic sent to the LLM. User's intent leads (highest
    // signal — "what you want to say"); page context follows as the
    // surrounding situation. Either alone is usable; both is best.
    let topic = "";
    if (userIntent) topic += "USER INTENT: " + userIntent + "\n\n";
    if (pageContext) topic += pageContext;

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

    // Inject refinement + prior output when this is a refine-pass.
    // The LLM gets the previous result as context AND the user's
    // instruction on how to tweak it. buildPrompt picks the REFINEMENT
    // marker out via regex and weights it heavily.
    if (refinement) {
      topic += "\n\n[REFINEMENT]: " + refinement;
      if (Array.isArray(lastDisplayedResults) && lastDisplayedResults.length) {
        const priorStr = lastDisplayedResults
          .map((r) => {
            if (typeof r === "string") return r;
            if (r && typeof r === "object") {
              if (r._isFullPost) return `TITLE: ${r.title || ""}\nBODY: ${r.body || ""}`;
              if (r.body) return r.body;
            }
            return "";
          })
          .filter(Boolean)
          .join("\n---\n")
          .slice(0, 2000);
        if (priorStr) topic += "\n\n[PRIOR OUTPUT — refine this]:\n" + priorStr;
      }
    }

    hideError();
    resultsEl.style.display = "none";
    loadingEl.style.display = "flex";
    generateBtn.disabled = true;
    // Bring the spinner into view so the user knows the popup is working
    requestAnimationFrame(() => {
      loadingEl.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    // Tone defaults to "default" — sub memory now carries community tone.
    // Persona auto-resolves from saved personas whose `sub` matches the
    // current subreddit.
    const tone = "default";
    // Persona picked via the chip row (auto-picked from sub-fit when
    // the popup opens; user can override by clicking another chip).
    const personaId = pickedPersonaId || "";
    // Mood applies to any mode that exposes the stance picker (comment + fullpost).
    const reaction = stanceRequired ? selectedReaction : null;

    // Store params for regenerate. Save the FULL composed topic (intent +
    // page context) so regenerate produces consistent output even if the
    // user navigates / clears inputs after generating.
    lastGenParams = { subreddit, topic, mode: currentMode, tone, personaId, reaction };

    // "Post" mode used to generate only a body. Reddit needs a title too,
    // and there's an existing `fullpost` generator that pair-generates
    // TITLE + FLAIR + BODY in one LLM call. Route post → fullpost so every
    // Post produces a title automatically. Comment mode splits into two
    // explicit modes downstream depending on whether a comment is picked:
    //   - no pick → mode: "comment"  → TARGET: the post
    //   - picked  → mode: "reply"    → TARGET: that specific comment
    // The split happens HERE so the prompt knows unambiguously what we
    // are responding to (used to be inferred from regex markers — fragile).
    let effectiveMode;
    if (currentMode === "post") effectiveMode = "fullpost";
    else if (currentMode === "comment" && selectedCommentIdx !== "") effectiveMode = "reply";
    else effectiveMode = currentMode;

    // Build the structured comment-side payload. None of this is in the
    // topic string — that stays for the user-intent + post-body content
    // the popup already manages. Empty fields mean "no signal here".
    let replyTargetPayload = null;
    let allCommentsBlockText = "";
    let parentChainBlockText = "";
    if (effectiveMode === "reply" && lastPageData?.allComments) {
      const idx = parseInt(selectedCommentIdx);
      const picked = lastPageData.allComments[idx];
      if (picked) {
        const analysis = detectSentiment(picked.text || "");
        replyTargetPayload = {
          author: picked.author || "someone",
          body: picked.text || "",
          isOP: !!picked.isOP,
          sentiment: analysis.label,
          types: analysis.type,
        };
        // Parent chain — full text of each ancestor comment.
        if (Array.isArray(picked.parentChain) && picked.parentChain.length) {
          parentChainBlockText = picked.parentChain.map((p) => {
            const role = p.isOP ? " (OP)" : "";
            return `--- u/${p.author}${role} wrote:\n${p.text}`;
          }).join("\n");
        }
      }
    }
    // "Other comments" block is the surrounding thread context. Always
    // include the same compressed list — for reply mode it's BACKGROUND,
    // for comment mode it's BACKGROUND too (the prompt builder labels
    // both ways correctly). Up to 25 comments, trimmed.
    if ((effectiveMode === "comment" || effectiveMode === "reply") &&
        Array.isArray(lastPageData?.allComments) && lastPageData.allComments.length > 0) {
      const pickedIdx = effectiveMode === "reply" ? parseInt(selectedCommentIdx) : -1;
      allCommentsBlockText = lastPageData.allComments.slice(0, 25).map((c, i) => {
        if (i === pickedIdx) return null; // skip the target — it's in replyTarget
        const role = c.isOP ? " (OP)" : "";
        const trimmed = c.text.length > 300 ? c.text.slice(0, 300) + "..." : c.text;
        return `${i + 1}. u/${c.author}${role}: ${trimmed}`;
      }).filter(Boolean).join("\n");
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "generate",
        subreddit,
        topic,
        mode: effectiveMode,
        tone,
        personaId: personaId || undefined,
        reaction: reaction || undefined,
        flavor: flavorState.flavor,
        promoStyle: flavorState.flavor === "promote" ? flavorState.promoStyle : undefined,
        projectId: flavorState.flavor === "promote" ? flavorState.projectId : undefined,
        // Thread continuity — when the user is on a Reddit post page,
        // memory will append this generation as a thread interaction.
        threadId: lastPageData?.threadId || null,
        threadPost: lastPageData?.threadPost || null,
        // Structured comment-side context — the prompt builder prefers
        // these over regex-parsing the topic string.
        replyTarget: replyTargetPayload,
        allCommentsBlock: allCommentsBlockText,
        parentChainBlock: parentChainBlockText,
        isUserOP: !!isUserOP,
      });

      if (response.error) {
        // Paywall responses come from background's webmatrices recordDownload
        // gate (response.paywall === true). Surface the upgrade URL in
        // the error toast — the popup-level wmLockedView already covers
        // the unauthenticated case at boot.
        showError(response.error);
      } else {
        displayResults(response.results);
        // After the first successful gen, the composer button becomes
        // "Regenerate" — every subsequent click iterates with current
        // popup state (user-intent doubles as the refinement steer).
        if (generateBtn) generateBtn.textContent = "Regenerate";

        // Bump indicator — generation count just changed for this sub.
        refreshMemoryIndicator();
        // Premium status comes from webmatrices.com auth now — no local
        // free-tier counter to refresh after a successful generation.
      }
    } catch (err) {
      showError("Failed to connect to background service. Try reopening the extension.");
    } finally {
      loadingEl.style.display = "none";
      generateBtn.disabled = false;
    }
  }

  // Regenerate + Refine merged into the composer — the Generate button
  // re-labels to "Regenerate" after the first run. If user-intent has
  // text and lastGenParams exists, that text is sent as a refinement
  // steer on the previous output; otherwise it's a fresh generate with
  // current popup state.

  // ===== Helpers for direct-API submit =====

  /**
   * Derive a workable Reddit post title from a generated body. Reddit caps
   * titles at 300 chars. We prefer the first sentence, falling back to the
   * first ~80-char chunk. Lowercase-friendly because the generator writes
   * lowercase reddit-style copy and we don't want to ALL-CAP it.
   */
  function pickPostTitle(body) {
    const clean = String(body || "").trim();
    if (!clean) return "untitled";
    // First sentence: stop at . ! ? followed by space/end, or first line.
    const firstLine = clean.split(/\n+/)[0].trim();
    const sentenceEnd = firstLine.search(/[.!?](\s|$)/);
    let candidate = sentenceEnd > 20
      ? firstLine.slice(0, sentenceEnd + 1).trim()
      : firstLine;
    if (candidate.length > 280) candidate = candidate.slice(0, 277) + "…";
    return candidate.slice(0, 300);
  }

  /**
   * Replace the action row of a result card with an inline success state
   * showing the new post's URL. No tab opens — the popup stays alive, the
   * user clicks the link if they want to verify the post.
   */
  function showSubmitResult(actionsEl, postBtn, postUrl) {
    actionsEl.innerHTML = "";
    actionsEl.className = "result-actions submit-success";

    const ok = document.createElement("span");
    ok.className = "submit-success-mark";
    ok.textContent = "✓ Posted";
    actionsEl.appendChild(ok);

    const view = document.createElement("a");
    view.href = postUrl;
    view.target = "_blank";
    view.rel = "noopener noreferrer";
    view.className = "act-btn primary";
    view.textContent = "View post";
    view.addEventListener("click", async (e) => {
      e.preventDefault();
      await snapshotState();
      chrome.tabs.create({ url: postUrl });
    });
    actionsEl.appendChild(view);
  }

  // ===== Display Results =====
  function displayResults(results) {
    // Track for snapshotState — Chrome may close the popup at any moment
    // (e.g. user clicks away, opens another tab) and we want to restore
    // on next open. Stores string[] for regular results OR
    // [{_isFullPost, ...}] for fullpost — both shapes are detectable on
    // restore. We snapshot at the end of this function (after rendering)
    // so external-link clicks AND natural popup-close paths both work.
    lastDisplayedResults = results;
    // After results render, the user-intent textarea becomes the
    // refinement steer for the next click. Reflect that in the placeholder.
    updateUserIntentPlaceholder();

    // Dispatch fullpost results to dedicated renderer
    if (results.length === 1 && results[0]?._isFullPost) {
      displayFullPostResult(results[0]);
      return;
    }

    // Comment-shaped results: clear-button reads "Clear drafts".
    if (clearResultsBtn) clearResultsBtn.textContent = "Clear drafts";

    resultsList.innerHTML = "";
    resultsEl.style.display = "block";
    // Smooth-scroll to the freshly-rendered results so the user doesn't have
    // to hunt for them.
    requestAnimationFrame(() => {
      resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    const hasSelectedComment = selectedCommentIdx !== "";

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
      actions.className = "result-actions one-primary";

      const mkBtn = (label, cls, fn) => {
        const b = document.createElement("button");
        b.className = "act-btn" + (cls ? " " + cls : "");
        b.textContent = label;
        b.addEventListener("click", fn);
        return b;
      };

      // ONE primary CTA per card. The single full-width orange button is
      // the only thing the user actually has to look at — copy is demoted
      // to a small icon next to it.
      const sub = subredditInput.value.trim().replace(/^r\//, "");
      let primaryBtn = null;

      if (currentMode === "comment" && hasSelectedComment) {
        primaryBtn = mkBtn("Reply", "primary cta-full", async () => {
          primaryBtn.disabled = true;
          primaryBtn.textContent = "...";
          await replyOnReddit(text, primaryBtn);
        });
      } else if (currentMode === "comment" && lastPageData?.postTitle) {
        // No specific comment selected — user is commenting on the POST
        // itself (Reddit's "Join the conversation" box). Distinct from
        // "Reply" which targets a specific comment's inline reply field.
        primaryBtn = mkBtn("Comment", "primary cta-full", async () => {
          primaryBtn.disabled = true;
          primaryBtn.textContent = "...";
          await commentOnPost(text, primaryBtn);
        });
      } else if (currentMode === "titles" && sub) {
        primaryBtn = mkBtn("Post to Reddit", "primary cta-full", async () => {
          const payload = { title: text };
          await copyToClipboard(text);
          // If already on the submit page, fill it in place (no new tab).
          if (await tryFillCurrentSubmit(sub, payload)) {
            showToast("Filled title in this tab");
            return;
          }
          await stashPendingPaste(payload);
          await openExternal(
            "https://www.reddit.com/r/" + encodeURIComponent(sub) +
            "/submit?title=" + encodeURIComponent(text)
          );
        });
      } else if (currentMode === "post" && sub) {
        // Post mode: we only generated a BODY — no title. Don't auto-fill
        // a title (the first 280 chars of a body makes a terrible title);
        // user types their own. If they want title + body together, that's
        // what fullpost mode is for.
        primaryBtn = mkBtn("Post to Reddit", "primary cta-full", async () => {
          await stashPendingPaste({ body: text });
          await copyToClipboard(text);
          showToast("Opening Reddit, filling body…");
          await openExternal(
            "https://www.reddit.com/r/" + encodeURIComponent(sub) + "/submit"
          );
        });
      }

      if (primaryBtn) actions.appendChild(primaryBtn);

      // Small copy icon — secondary, doesn't compete with the orange CTA.
      const copyBtn = mkIconCopyBtn(() => copyToClipboard(text));
      actions.appendChild(copyBtn);

      card.appendChild(meta);
      card.appendChild(textEl);
      card.appendChild(actions);
      resultsList.appendChild(card);
    });

    // Snapshot immediately — covers the case where the popup closes
    // naturally (user clicks away, switches tabs) before any external
    // link is hit. Without this the snapshot was only taken when
    // openExternal fired, so plain blur lost the results.
    snapshotState().catch(() => {});
  }

  // Lucide "copy" icon — small icon button used as the demoted secondary
  // action on every result card. The label lives in title/aria-label only.
  function mkIconCopyBtn(onClick, label) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "act-btn icon-btn";
    const lbl = label || "Copy";
    b.title = lbl;
    b.setAttribute("aria-label", lbl);
    b.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
    b.addEventListener("click", onClick);
    return b;
  }

  // ===== Display Full Post Result =====
  function displayFullPostResult(result) {
    resultsList.innerHTML = "";
    resultsEl.style.display = "block";
    // Long-form post on screen — relabel the clear-button so the user
    // doesn't have to map "drafts" to "the post I just generated".
    if (clearResultsBtn) clearResultsBtn.textContent = "Clear post";
    requestAnimationFrame(() => {
      resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    const card = document.createElement("div");
    card.className = "result-card fullpost-card";

    // Title section — label + copy icon in a flex header so the icon
    // is anchored to the title it copies, not piled at the card footer.
    const titleSection = document.createElement("div");
    titleSection.className = "fullpost-section";
    const titleHeader = document.createElement("div");
    titleHeader.className = "fullpost-section-header";
    const titleLabel = document.createElement("div");
    titleLabel.className = "fullpost-label-text";
    titleLabel.textContent = "TITLE";
    titleHeader.appendChild(titleLabel);
    titleHeader.appendChild(mkIconCopyBtn(() => copyToClipboard(result.title || ""), "Copy title"));
    const titleText = document.createElement("div");
    titleText.className = "result-text";
    titleText.textContent = result.title;
    titleSection.appendChild(titleHeader);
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

    // Body section — same pattern: label + copy icon in a flex header.
    const bodySection = document.createElement("div");
    bodySection.className = "fullpost-section";
    const bodyHeader = document.createElement("div");
    bodyHeader.className = "fullpost-section-header";
    const bodyLabel = document.createElement("div");
    bodyLabel.className = "fullpost-label-text";
    bodyLabel.textContent = "BODY";
    bodyHeader.appendChild(bodyLabel);
    bodyHeader.appendChild(mkIconCopyBtn(() => copyToClipboard(result.body || ""), "Copy body"));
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

    bodySection.appendChild(bodyHeader);
    bodySection.appendChild(meta);
    bodySection.appendChild(bodyText);

    card.appendChild(titleSection);
    card.appendChild(flairSection);
    card.appendChild(bodySection);

    // Actions — ONE primary CTA, copy buttons demoted to small icons.
    const actions = document.createElement("div");
    actions.className = "result-actions one-primary";

    const mkBtn = (label, cls, fn) => {
      const b = document.createElement("button");
      b.className = "act-btn" + (cls ? " " + cls : "");
      b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };

    // Post to Reddit — opens the submit page (any subreddit, from any tab)
    // and fills title + body via background's onUpdated listener.
    // The legacy fillSubmitPage helper required the user to already be on
    // a Reddit submit tab; the new flow works from anywhere.
    const sub = subredditInput.value.trim().replace(/^r\//, "");
    if (sub) {
      const postBtn = mkBtn("Post to Reddit", "primary cta-full", async () => {
        postBtn.disabled = true;
        const payload = { title: result.title || "", body: result.body || "" };
        await copyToClipboard(result.body || "");

        // Fast path: already on /r/<sub>/submit — fill in place.
        if (await tryFillCurrentSubmit(sub, payload)) {
          postBtn.textContent = "Filled!";
          setTimeout(() => { postBtn.textContent = "Post to Reddit"; postBtn.disabled = false; }, 3000);
          return;
        }

        postBtn.textContent = "Opening Reddit…";
        await stashPendingPaste(payload);
        await openExternal(
          "https://www.reddit.com/r/" + encodeURIComponent(sub) + "/submit"
        );
      });
      actions.appendChild(postBtn);
    }
    // Copy buttons live inline next to their section labels above.

    card.appendChild(actions);
    resultsList.appendChild(card);
    // Same snapshot-on-render policy as displayResults — captures the
    // fullpost state for restore across popup close.
    snapshotState().catch(() => {});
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


  // ===== Display Bulk Results =====
  // displayBulkResults removed with bulk mode. Use crossPost suggestions
  // for the multi-sub workflow.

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

    editActions.appendChild(doneBtn);
    editActions.appendChild(cancelBtn);

    const actionsRow = card.querySelector(".result-actions");
    card.insertBefore(textarea, actionsRow);
    card.insertBefore(editActions, actionsRow);
    textarea.focus();
  }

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

  // ===== Comment on Post =====
  // Fills the post-level "Join the conversation" composer. Parallels
  // replyOnReddit but targets the post's own comment box, not a specific
  // comment's reply field. Subject to the same cooldown + session limits.
  async function commentOnPost(text, btn) {
    if (!lastPageData) {
      showToast("Reload the page first.");
      btn.textContent = "Comment"; btn.disabled = false;
      return;
    }
    // No cooldown / session-limit gating here. Filling the composer is
    // NOT submitting — the user still has to click Reddit's Comment
    // button manually. They should be free to swap between generated
    // options without waiting. The cooldown starts only on actual
    // submission (handled via memoryConfirmSubmitted in the submit watcher).

    btn.disabled = true;
    btn.textContent = "Filling...";

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectPostComment,
        args: [text],
      });
      const result = results?.[0]?.result;
      if (result?.success) {
        btn.textContent = "Filled!";
        showToast("Comment filled. Review and submit on Reddit.");
        if (lastPageData?.threadId && lastPageData?.threadPost) {
          chrome.runtime.sendMessage({
            type: "memoryMarkFilled",
            threadId: lastPageData.threadId,
            post: lastPageData.threadPost,
            url: tab?.url || lastPageData.threadPost.url || "",
            userGenerated: text,
          }).catch(() => {});
        }
        // Reset the button back to "Comment" after a beat so the user
        // can fill again with a different option without waiting.
        setTimeout(() => { btn.textContent = "Comment"; btn.disabled = false; }, 1500);
      } else {
        btn.textContent = "Couldn't find composer";
        showToast(result?.error || "Couldn't find the comment box. Copy + paste manually.");
        await copyToClipboard(text);
        setTimeout(() => { btn.textContent = "Comment"; btn.disabled = false; }, 3000);
      }
    } catch (e) {
      btn.textContent = "Failed";
      showToast("Failed: " + (e?.message || "unknown error"));
      setTimeout(() => { btn.textContent = "Comment"; btn.disabled = false; }, 3000);
    }
  }


  // ===== Reply on Reddit =====
  async function replyOnReddit(text, btn) {
    const commentIdx = parseInt(selectedCommentIdx);
    if (isNaN(commentIdx) || !lastPageData) {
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
      showToast("Careful: " + sessionReplyCount + " replies this session. Space them out!");
    }

    btn.disabled = true;
    btn.textContent = "Replying...";

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      // Pass PLAIN text (strip markdown) + author for reliable matching
      const selectedComment = lastPageData.allComments[commentIdx];
      const rawText = selectedComment?.text || "";
      // Strip markdown formatting to get plain text for matching against textContent
      const commentText = rawText
        .replace(/```[\s\S]*?```/g, " ")    // code blocks
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url) -> text
        .replace(/\*\*([^*]*)\*\*/g, "$1")  // **bold** -> bold
        .replace(/\*([^*]*)\*/g, "$1")      // *italic* -> italic
        .replace(/^>\s*/gm, "")             // > quotes
        .replace(/^[-*]\s+/gm, "")          // list items
        .replace(/^\d+\.\s+/gm, "")         // numbered lists
        .replace(/\n+/g, " ")               // newlines to spaces
        .trim();
      const commentAuthor = selectedComment?.author || "";

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectReply,
        args: [commentIdx, text, commentText, commentAuthor],
      });

      const result = results?.[0]?.result;
      if (result?.success) {
        btn.textContent = "Sent!";
        showToast("Auto-replying on Reddit...");
        // FILL stamp — text is in Reddit's box. The actual submit is
        // detected separately by the content-script submit-button hook
        // (Track B); that fires memoryConfirmSubmitted.
        if (lastPageData?.threadId && lastPageData?.threadPost) {
          chrome.runtime.sendMessage({
            type: "memoryMarkFilled",
            threadId: lastPageData.threadId,
            post: lastPageData.threadPost,
            url: tab?.url || lastPageData.threadPost.url || "",
            userGenerated: text,
          }).catch(() => {});
        }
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


  // ===== Copy to Clipboard =====
  async function copyToClipboard(text) {
    await navigator.clipboard.writeText(text);
    showToast("Copied to clipboard!");
  }

  // ===== Feature #7: Persona System =====
  const personaSaveBtn = document.getElementById("persona-save-btn");
  const personaListEl = document.getElementById("persona-list");
  const personaEmpty = document.getElementById("persona-empty");

  personaSaveBtn?.addEventListener("click", async () => {
    const name = document.getElementById("persona-name").value.trim();
    const kind = (document.getElementById("persona-kind")?.value === "promote") ? "promote" : "general";
    const description = document.getElementById("persona-desc").value.trim();
    const age = document.getElementById("persona-age").value.trim();
    const interests = document.getElementById("persona-interests").value.trim();
    const quirks = document.getElementById("persona-quirks").value.trim();

    if (!name) { showToast("Persona needs a name."); return; }

    const persona = {
      id: Date.now().toString(),
      name,
      kind,
      description,
      age,
      interests,
      quirks,
    };

    const personas = await loadPersonas();
    personas.push(persona);
    await chrome.storage.local.set({ personas });

    // Clear form
    document.getElementById("persona-name").value = "";
    if (document.getElementById("persona-kind")) document.getElementById("persona-kind").value = "general";
    document.getElementById("persona-desc").value = "";
    document.getElementById("persona-age").value = "";
    document.getElementById("persona-interests").value = "";
    document.getElementById("persona-quirks").value = "";

    showToast("Persona saved!");
    refreshPersonaList();
    populatePersonaSelect();
  });

  // Local UI-refresh helper. Used to be called loadPersonas() but that
  // collided with the import from persona-store.js — function declarations
  // hoist, so every `loadPersonas()` call inside this DOMContentLoaded
  // scope was hitting the local one and recursing infinitely. Rename.
  async function refreshPersonaList() {
    // Refresh the inline chip row too — it shares the same personas store.
    renderPersonaChips();
    const personas = await loadPersonas();
    personaListEl.innerHTML = "";

    if (personas.length === 0) {
      personaEmpty.style.display = "block";
      return;
    }

    personaEmpty.style.display = "none";

    personas.forEach((p) => {
      // Saved persona uses the same visual shape as a suggested card —
      // single source of style for the persona surface. Header has name +
      // sub chip + Delete; body shows the verbatim sample comments.
      const card = document.createElement("div");
      card.className = "persona-suggest-card";

      const head = document.createElement("div");
      head.className = "persona-suggest-head";
      const name = document.createElement("span");
      name.className = "persona-suggest-name";
      name.textContent = p.name;
      head.appendChild(name);

      const fit = document.createElement("span");
      fit.className = "persona-suggest-fit";
      fit.textContent = p.sub ? `r/${p.sub}` : "";
      head.appendChild(fit);

      const actions = document.createElement("div");
      actions.className = "persona-suggest-actions";
      const delBtn = document.createElement("button");
      delBtn.className = "dismiss";
      delBtn.textContent = "✕";
      delBtn.title = "Delete this persona";
      delBtn.addEventListener("click", async () => {
        await removePersona(p.id);
        showToast("Deleted.");
        renderPersonaChips();
        refreshPersonaList();
      });
      actions.appendChild(delBtn);
      head.appendChild(actions);

      card.appendChild(head);

      if (Array.isArray(p.samples) && p.samples.length) {
        const samplesEl = document.createElement("div");
        samplesEl.className = "persona-suggest-samples";
        p.samples.forEach((s) => {
          const line = document.createElement("blockquote");
          line.className = "persona-suggest-sample";
          line.textContent = String(s || "");
          samplesEl.appendChild(line);
        });
        card.appendChild(samplesEl);
      }

      // Persona rules — user-typed directives applied at generate time
      // for THIS voice. Optional; empty list = nothing renders here.
      const rulesEl = document.createElement("div");
      rulesEl.className = "persona-rules";
      const renderRules = () => {
        rulesEl.innerHTML = "";
        const head = document.createElement("div");
        head.className = "persona-rules-head";
        head.textContent = "Rules";
        rulesEl.appendChild(head);

        const list = Array.isArray(p.rules) ? p.rules : [];
        if (list.length === 0) {
          const empty = document.createElement("div");
          empty.className = "persona-rules-empty";
          empty.textContent = "no rules yet — e.g. \"do not start with 'Honestly'\"";
          rulesEl.appendChild(empty);
        } else {
          const ul = document.createElement("ul");
          ul.className = "persona-rules-list";
          list.forEach((r, idx) => {
            const li = document.createElement("li");
            li.className = "persona-rule-item";
            const text = document.createElement("span");
            text.className = "persona-rule-text";
            text.textContent = String(r);
            const del = document.createElement("button");
            del.type = "button";
            del.className = "persona-rule-del";
            del.title = "Remove this rule";
            del.textContent = "✕";
            del.addEventListener("click", async () => {
              const next = (Array.isArray(p.rules) ? p.rules : []).filter((_, i) => i !== idx);
              const updated = await updatePersona(p.id, { rules: next });
              if (updated) p.rules = updated.rules;
              renderRules();
            });
            li.appendChild(text);
            li.appendChild(del);
            ul.appendChild(li);
          });
          rulesEl.appendChild(ul);
        }

        const inputRow = document.createElement("div");
        inputRow.className = "persona-rule-input-row";
        const input = document.createElement("input");
        input.type = "text";
        input.className = "persona-rule-input";
        input.placeholder = "Add a rule (e.g. do not start with \"Honestly\")";
        input.maxLength = 140;
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "persona-rule-add";
        addBtn.textContent = "+";
        const submit = async () => {
          const v = String(input.value || "").trim();
          if (!v) return;
          const next = [...(Array.isArray(p.rules) ? p.rules : []), v];
          const updated = await updatePersona(p.id, { rules: next });
          if (updated) p.rules = updated.rules;
          input.value = "";
          renderRules();
        };
        addBtn.addEventListener("click", submit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        });
        inputRow.appendChild(input);
        inputRow.appendChild(addBtn);
        rulesEl.appendChild(inputRow);
      };
      renderRules();
      card.appendChild(rulesEl);

      personaListEl.appendChild(card);
    });
  }

  // ===== Sub Memory rendering =====
  // Per-card expanded state. Defaults to ALL COLLAPSED on popup open —
  // memory tab has many subs and a wall of expanded cards is overwhelming.
  // Toggle adds the sub to this set when the user opens its card.
  const _subMemoryExpanded = new Set();
  const _subMemoryEditing = new Map(); // `${sub}|${category}|${index}` -> ""

  document.getElementById("sub-memory-refresh-btn")?.addEventListener("click", () => {
    renderSubMemoryCards();
  });

  function relativeTime(ts) {
    if (!ts) return "never";
    const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  }

  async function renderSubMemoryCards() {
    const listEl = document.getElementById("sub-memory-list");
    const emptyEl = document.getElementById("sub-memory-empty");
    if (!listEl) return;
    let profiles = {};
    try {
      const res = await chrome.runtime.sendMessage({ type: "memoryListSubProfiles" });
      profiles = res?.profiles || {};
    } catch (_) {
      profiles = {};
    }
    listEl.innerHTML = "";
    const subs = Object.keys(profiles).sort((a, b) =>
      (profiles[b].updatedAt || 0) - (profiles[a].updatedAt || 0)
    );
    const detail = document.getElementById("hist-memory-detail");
    if (detail) detail.textContent = `${subs.length} profile${subs.length === 1 ? "" : "s"}`;
    if (subs.length === 0) {
      emptyEl.style.display = "block";
      return;
    }
    emptyEl.style.display = "none";

    // Pre-compute which subs are currently studying. Async in batch so
    // each card render stays sync. isRunning honors the lifecycle
    // module's stale-detection — orphan locks from crashed studies
    // resolve to false here.
    const studyingSet = new Set();
    await Promise.all(subs.map(async (sub) => {
      if (await kfIsRunning(LAST_STUDY_KEY, sub)) studyingSet.add(sub);
    }));

    for (const sub of subs) {
      listEl.appendChild(buildSubMemoryCard(sub, profiles[sub], studyingSet.has(sub)));
    }
  }

  function buildSubMemoryCard(sub, profile, studying = false) {
    const card = document.createElement("div");
    card.className = "sub-memory-card";
    card.dataset.sub = sub;

    const head = document.createElement("div");
    head.className = "sub-memory-head";

    const title = document.createElement("span");
    title.textContent = `r/${sub}`;
    head.appendChild(title);

    const meta = document.createElement("span");
    meta.className = "meta";
    const n = profile.studiedPostCount || 0;
    const updated = profile.lastStudiedAt
      ? `studied ${relativeTime(profile.lastStudiedAt)}`
      : "not yet studied";
    meta.textContent = `· ${n} post${n === 1 ? "" : "s"} · ${updated}`;
    head.appendChild(meta);

    const updateBtn = document.createElement("button");
    updateBtn.className = "sm-btn";
    // In-flight state comes from the op-lifecycle module (kf_lastStudy
    // keyed by sub). The renderer computed `studying` for us via
    // isRunning(), which already honors stale-detection — so orphan
    // locks from crashed studies are reported as not-running here.
    if (studying) {
      updateBtn.textContent = "Updating…";
      updateBtn.disabled = true;
    } else {
      updateBtn.textContent = "Update now";
    }
    updateBtn.addEventListener("click", async () => {
      if (studying) return;
      // Pre-record the running state via the lifecycle module BEFORE
      // dispatching the message. This guarantees the storage record
      // exists by the time any storage.onChanged / renderSubMemoryCards
      // re-render runs — so the rebuilt card sees `studying: true` and
      // shows "Updating…" without flicker. Background's withLifecycle
      // then overwrites this same record with completedAt + payload on
      // done. Single source of truth, one write path.
      kfRecordRunning(LAST_STUDY_KEY, { sub }, sub).catch(() => {});
      try {
        const res = await chrome.runtime.sendMessage({
          type: "memoryDistillSub",
          sub,
          force: true,
        });
        if (res?.ok) showToast("Memory updated for r/" + sub);
        else showToast(res?.error || "Distillation failed");
      } catch (e) {
        // Popup may have been closed mid-await; studySub continues in
        // the background. The lifecycle record carries the state, so
        // popup reopen re-renders correctly via the storage listener.
        showToast("Distillation failed: " + (e?.message || e));
      }
      // No manual re-render needed — the storage.onChanged listener
      // fires the moment background writes the done/error record.
    });
    head.appendChild(updateBtn);

    const toggleBtn = document.createElement("button");
    toggleBtn.className = "sm-toggle";
    const collapsed = !_subMemoryExpanded.has(sub);
    toggleBtn.textContent = collapsed ? "▸" : "▾";
    toggleBtn.title = collapsed ? "Expand" : "Collapse";
    toggleBtn.addEventListener("click", () => {
      if (_subMemoryExpanded.has(sub)) _subMemoryExpanded.delete(sub);
      else _subMemoryExpanded.add(sub);
      renderSubMemoryCards();
    });
    head.appendChild(toggleBtn);

    card.appendChild(head);

    if (collapsed) return card;

    const body = document.createElement("div");
    body.className = "sub-memory-body";

    const ws = profile.writingStyle || {};
    if (Array.isArray(ws.tone) && ws.tone.length) {
      const line = document.createElement("div");
      line.className = "style-line";
      line.innerHTML = `<b>Tone:</b> ${escHtml(ws.tone.join(", "))}`;
      body.appendChild(line);
    }
    if (ws.voice) {
      const line = document.createElement("div");
      line.className = "style-line";
      line.innerHTML = `<b>Voice:</b> ${escHtml(ws.voice)}`;
      body.appendChild(line);
    }
    if (ws.lengthRange) {
      const bits = [];
      const post = ws.lengthRange.post, cmt = ws.lengthRange.comment;
      if (Array.isArray(post) && post.length === 2) bits.push(`${post[0]}-${post[1]} words/post`);
      if (Array.isArray(cmt) && cmt.length === 2) bits.push(`${cmt[0]}-${cmt[1]} sents/comment`);
      if (bits.length) {
        const line = document.createElement("div");
        line.className = "style-line";
        line.innerHTML = `<b>Length:</b> ${escHtml(bits.join(" · "))}`;
        body.appendChild(line);
      }
    }
    if (ws.formality) {
      const line = document.createElement("div");
      line.className = "style-line";
      line.innerHTML = `<b>Formality:</b> ${escHtml(ws.formality)}`;
      body.appendChild(line);
    }
    if (profile.confidence) {
      const line = document.createElement("div");
      line.className = "style-line";
      line.innerHTML = `<b>Confidence:</b> ${escHtml(profile.confidence)}`;
      body.appendChild(line);
    }

    // Mode-split lists — the new sub-study prompt produces these directly,
    // separated by post vs comment context. Legacy whatWorks/whatFails
    // (mode-agnostic) are still shown ONLY when present so old profiles
    // don't appear empty; new studies populate the split versions.
    appendObjList(body, sub, "What Works For Posts", "whatWorksForPosts", profile.whatWorksForPosts || []);
    appendObjList(body, sub, "What Fails For Posts", "whatFailsForPosts", profile.whatFailsForPosts || []);
    appendObjList(body, sub, "What Works For Comments", "whatWorksForComments", profile.whatWorksForComments || []);
    appendObjList(body, sub, "What Fails For Comments", "whatFailsForComments", profile.whatFailsForComments || []);
    if (Array.isArray(profile.whatWorks) && profile.whatWorks.length) {
      appendObjList(body, sub, "What Works (legacy)", "whatWorks", profile.whatWorks);
    }
    if (Array.isArray(profile.whatFails) && profile.whatFails.length) {
      appendObjList(body, sub, "What Fails (legacy)", "whatFails", profile.whatFails);
    }
    appendStringList(body, sub, "Openers That Land", "openerPatterns", profile.openerPatterns || []);
    appendStringList(body, sub, "Community Taboos", "communityTaboos", profile.communityTaboos || []);
    if (Array.isArray(profile.viralFormulas) && profile.viralFormulas.length) {
      appendFormulaList(body, sub, profile.viralFormulas);
    }
    if (Array.isArray(profile.bannedPhrases) && profile.bannedPhrases.length) {
      appendStringList(body, sub, "Banned Phrases", "bannedPhrases", profile.bannedPhrases);
    }


    const clearRow = document.createElement("div");
    clearRow.className = "clear-row";
    const clearBtn = document.createElement("button");
    clearBtn.className = "clear-btn";
    clearBtn.textContent = "Clear memory for r/" + sub;
    clearBtn.addEventListener("click", async () => {
      if (!confirm(`Clear all memory for r/${sub}? This deletes the studied profile; it will rebuild on the next visit.`)) return;
      try {
        await chrome.runtime.sendMessage({ type: "memoryClearSub", sub });
        showToast("Cleared memory for r/" + sub);
        _subMemoryExpanded.delete(sub);
        renderSubMemoryCards();
        refreshMemoryIndicator();
      } catch (_) {}
    });
    clearRow.appendChild(clearBtn);
    body.appendChild(clearRow);

    card.appendChild(body);
    return card;
  }

  function appendObjList(parent, sub, label, category, items) {
    if (!items.length) return;
    const head = document.createElement("div");
    head.className = "sub-memory-cat";
    head.textContent = label;
    parent.appendChild(head);
    items.forEach((it, idx) => {
      const row = renderItemRow({
        sub, category, index: idx,
        text: it.pattern || "",
        pinned: !!it.pinned,
        confidence: typeof it.confidence === "number" ? it.confidence : null
      });
      parent.appendChild(row);
    });
  }

  function appendStringList(parent, sub, label, category, items) {
    if (!items.length) return;
    const head = document.createElement("div");
    head.className = "sub-memory-cat";
    head.textContent = label;
    parent.appendChild(head);
    items.forEach((it, idx) => {
      const row = renderItemRow({
        sub, category, index: idx,
        text: String(it || ""),
        pinned: false,
        confidence: null
      });
      parent.appendChild(row);
    });
  }

  function appendFormulaList(parent, sub, formulas) {
    if (!formulas.length) return;
    const head = document.createElement("div");
    head.className = "sub-memory-cat";
    head.textContent = "Viral Formulas";
    parent.appendChild(head);
    formulas.forEach((f) => {
      const row = document.createElement("div");
      row.className = "sub-memory-item";
      const dot = document.createElement("span"); dot.className = "dot"; dot.textContent = "·";
      const txt = document.createElement("span"); txt.className = "txt";
      txt.innerHTML = `<b>${escHtml(f.name || "")}</b>${f.structure ? " · " + escHtml(f.structure) : ""}`;
      row.appendChild(dot);
      row.appendChild(txt);
      parent.appendChild(row);
    });
  }

  function renderItemRow({ sub, category, index, text, pinned, confidence }) {
    const editKey = `${sub}|${category}|${index}`;
    const isEditing = _subMemoryEditing.has(editKey);
    const row = document.createElement("div");
    row.className = "sub-memory-item" + (pinned ? " pinned" : "");

    const dot = document.createElement("span"); dot.className = "dot"; dot.textContent = "·";
    row.appendChild(dot);

    if (isEditing) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "sm-edit";
      input.value = _subMemoryEditing.get(editKey) || text;
      input.addEventListener("input", (e) => _subMemoryEditing.set(editKey, e.target.value));
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") cancel();
      });
      row.appendChild(input);

      const save = document.createElement("button");
      save.className = "sm-btn-mini";
      save.textContent = "Save";
      save.addEventListener("click", commit);
      row.appendChild(save);

      const cancelBtn = document.createElement("button");
      cancelBtn.className = "sm-btn-mini";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", cancel);
      row.appendChild(cancelBtn);

      async function commit() {
        const val = _subMemoryEditing.get(editKey) || "";
        _subMemoryEditing.delete(editKey);
        try {
          await chrome.runtime.sendMessage({
            type: "memoryUpdateProfileItem",
            sub, category, index, op: "edit", value: val,
          });
        } catch (_) {}
        renderSubMemoryCards();
      }
      function cancel() {
        _subMemoryEditing.delete(editKey);
        renderSubMemoryCards();
      }

      setTimeout(() => input.focus(), 0);
      return row;
    }

    const txt = document.createElement("span");
    txt.className = "txt";
    txt.textContent = text;
    row.appendChild(txt);

    if (confidence != null) {
      const c = document.createElement("span");
      c.className = "conf";
      c.textContent = Math.round(confidence * 100) + "%";
      row.appendChild(c);
    }

    // Pin/unpin applies to all object-list (whatWorks/whatFails) categories,
    // including the mode-split variants.
    const PINNABLE = new Set([
      "whatWorks", "whatFails",
      "whatWorksForPosts", "whatFailsForPosts",
      "whatWorksForComments", "whatFailsForComments",
    ]);
    if (PINNABLE.has(category)) {
      const pinBtn = document.createElement("button");
      pinBtn.className = "sm-btn-mini";
      pinBtn.textContent = pinned ? "Unpin" : "Pin";
      pinBtn.title = pinned ? "Stop protecting this item" : "Lock this item against distillation";
      pinBtn.addEventListener("click", async () => {
        try {
          await chrome.runtime.sendMessage({
            type: "memoryUpdateProfileItem",
            sub, category, index, op: pinned ? "unpin" : "pin",
          });
        } catch (_) {}
        renderSubMemoryCards();
      });
      row.appendChild(pinBtn);
    }

    const editBtn = document.createElement("button");
    editBtn.className = "sm-btn-mini";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => {
      _subMemoryEditing.set(editKey, text);
      renderSubMemoryCards();
    });
    row.appendChild(editBtn);

    const delBtn = document.createElement("button");
    delBtn.className = "sm-btn-mini";
    delBtn.textContent = "✕";
    delBtn.title = "Delete this item";
    delBtn.addEventListener("click", async () => {
      try {
        await chrome.runtime.sendMessage({
          type: "memoryUpdateProfileItem",
          sub, category, index, op: "delete",
        });
      } catch (_) {}
      renderSubMemoryCards();
    });
    row.appendChild(delBtn);

    return row;
  }

  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[c]);
  }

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
        // The header refresh button is gone — manual re-read is now via R.
        readPage().catch(() => { /* listener teardown, ignore */ });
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

  // ===== Settings tab (in-popup replacement for options.html) =====
  // All sections live here: AI providers, Memory, Project, Personas, Premium.
  // Each section is responsible for its own load/save; loadSettingsTab is
  // the single entry point called when the tab activates.

  const aiSavedList       = document.getElementById("ai-saved-list");
  const aiSavedEmpty      = document.getElementById("ai-saved-empty");
  const aiAddBtn          = document.getElementById("ai-add-btn");
  const aiAddForm         = document.getElementById("ai-add-form");
  const aiAddProvider     = document.getElementById("ai-add-provider");
  enhanceSelect(aiAddProvider);
  const aiAddUrlField     = document.getElementById("ai-add-url-field");
  const aiAddUrl          = document.getElementById("ai-add-url");
  const aiAddKey          = document.getElementById("ai-add-key");
  const aiAddKeyLink      = document.getElementById("ai-add-key-link");
  const aiAddModel        = document.getElementById("ai-add-model");
  const aiAddModelOptions = document.getElementById("ai-add-model-options");
  const aiAddCancel       = document.getElementById("ai-add-cancel");
  const aiAddSave         = document.getElementById("ai-add-save");

  let aiCatalog = null;   // populated lazily — provider definitions from background
  let aiState   = null;   // { active, providers: {...} }

  async function loadSettingsTab() {
    await Promise.all([
      refreshAiSection(),
      loadMemorySettings(),
      loadProjectSettings(),
      refreshPersonaList(),
    ]);
  }

  // ----- AI providers -----

  async function refreshAiSection() {
    if (!aiCatalog) {
      const cat = await chrome.runtime.sendMessage({ type: "aiGetCatalog" });
      aiCatalog = cat?.catalog || {};
      // Populate provider dropdown once.
      aiAddProvider.innerHTML = "";
      for (const [id, p] of Object.entries(aiCatalog)) {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = p.name + (p.localOnly ? " (local)" : "");
        aiAddProvider.appendChild(opt);
      }
      refreshSelect(aiAddProvider);
    }
    const res = await chrome.runtime.sendMessage({ type: "aiGetProviders" });
    aiState = res || { active: "", providers: {} };
    renderSavedProviders();
  }

  function renderSavedProviders() {
    aiSavedList.innerHTML = "";
    const ids = Object.keys(aiState.providers);
    if (ids.length === 0) {
      if (aiSavedEmpty) aiSavedEmpty.style.display = "";
      return;
    }
    if (aiSavedEmpty) aiSavedEmpty.style.display = "none";
    // Active provider first; rest by addedAt desc.
    ids.sort((a, b) => {
      if (a === aiState.active) return -1;
      if (b === aiState.active) return 1;
      return (aiState.providers[b].addedAt || 0) - (aiState.providers[a].addedAt || 0);
    });
    for (const id of ids) {
      aiSavedList.appendChild(buildSavedRow(id));
    }
  }

  function buildSavedRow(id) {
    const entry = aiState.providers[id];
    const def = aiCatalog[id];
    if (!def) return document.createComment("unknown provider " + id);
    const isActive = aiState.active === id;
    const row = document.createElement("div");
    row.className = "ai-saved-row" + (isActive ? " active" : "");

    const name = document.createElement("span");
    name.className = "row-name";
    name.textContent = def.name;
    row.appendChild(name);

    const model = document.createElement("span");
    model.className = "row-model";
    model.textContent = entry.model || def.defaultModel || "";
    row.appendChild(model);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    if (isActive) {
      // Active provider — show readiness badge instead of an action.
      const ready = entry.hasKey || def.localOnly;
      const badge = document.createElement("span");
      badge.className = "ai-active-status" + (ready ? "" : " error");
      badge.textContent = ready ? "Ready" : "Missing key";
      actions.appendChild(badge);
    } else {
      const activate = document.createElement("button");
      activate.className = "row-btn activate";
      activate.textContent = "Use";
      activate.title = "Set as active provider";
      activate.addEventListener("click", async () => {
        const res = await chrome.runtime.sendMessage({ type: "aiSetActive", id });
        if (res?.ok) { await refreshAiSection(); showToast("Switched to " + def.name); }
      });
      actions.appendChild(activate);
    }

    const edit = document.createElement("button");
    edit.className = "row-btn edit";
    edit.textContent = "Edit";
    edit.title = "Change model / key / URL for this provider";
    edit.addEventListener("click", () => openEditForm(id));
    actions.appendChild(edit);

    const remove = document.createElement("button");
    remove.className = "row-btn remove";
    remove.textContent = "✕";
    remove.title = "Remove this provider";
    remove.addEventListener("click", async () => {
      if (!confirm(`Remove ${def.name}?`)) return;
      const res = await chrome.runtime.sendMessage({ type: "aiRemoveProvider", id });
      if (res?.ok) { await refreshAiSection(); showToast("Removed " + def.name); }
    });
    actions.appendChild(remove);

    row.appendChild(actions);
    return row;
  }

  /** Open the add/edit form pre-populated with an existing provider's
   *  saved values. The key field stays empty with a placeholder telling
   *  the user we'll keep their saved key if left blank. */
  function openEditForm(id) {
    const def = aiCatalog[id];
    const entry = aiState.providers[id];
    if (!def || !entry) return;
    aiAddForm.style.display = "";
    aiAddBtn.style.display = "none";
    // Lock the provider dropdown to this provider — editing one provider
    // shouldn't let the user accidentally save fields under another id.
    aiAddProvider.value = id;
    refreshAddFormForProvider(id);
    aiAddProvider.disabled = true;
    refreshSelect(aiAddProvider);
    // Pre-fill model + url; leave key empty with a "keep existing" hint.
    aiAddModel.value = entry.model || def.defaultModel || "";
    if (def.needsUrl) aiAddUrl.value = entry.url || "";
    aiAddKey.value = "";
    aiAddKey.placeholder = entry.hasKey
      ? `Saved key ${entry.keyTail || ""}. Leave blank to keep`
      : (def.keyHint || "API key");
    setTimeout(() => aiAddModel.focus(), 0);
  }

  function refreshAddFormForProvider(id) {
    const def = aiCatalog[id];
    if (!def) return;
    aiAddUrlField.style.display = def.needsUrl ? "" : "none";
    aiAddKey.placeholder = def.keyHint || "API key";
    aiAddKey.disabled = false;
    aiAddModel.value = def.defaultModel || "";
    aiAddModel.placeholder = def.defaultModel || "Model name";
    aiAddModelOptions.innerHTML = "";
    (def.models || []).forEach((m) => {
      const o = document.createElement("option");
      o.value = m;
      aiAddModelOptions.appendChild(o);
    });
    if (def.keyUrl) {
      aiAddKeyLink.href = def.keyUrl;
      aiAddKeyLink.style.display = "";
    } else {
      aiAddKeyLink.style.display = "none";
    }
  }

  aiAddBtn?.addEventListener("click", () => {
    aiAddForm.style.display = "";
    aiAddBtn.style.display = "none";
    // Coming from "Add new" — make sure the provider dropdown is editable
    // (Edit mode locks it; Add mode unlocks it).
    aiAddProvider.disabled = false;
    refreshSelect(aiAddProvider);
    refreshAddFormForProvider(aiAddProvider.value);
    aiAddKey.value = "";
    aiAddUrl.value = "";
    setTimeout(() => aiAddKey.focus(), 0);
  });

  aiAddCancel?.addEventListener("click", () => {
    aiAddForm.style.display = "none";
    aiAddBtn.style.display = "";
    aiAddProvider.disabled = false;
    refreshSelect(aiAddProvider);
  });

  aiAddProvider?.addEventListener("change", () => refreshAddFormForProvider(aiAddProvider.value));

  aiAddSave?.addEventListener("click", async () => {
    const id = aiAddProvider.value;
    const key = aiAddKey.value.trim();
    const model = aiAddModel.value.trim() || (aiCatalog[id]?.defaultModel || "");
    const url = aiCatalog[id]?.needsUrl ? aiAddUrl.value.trim() : undefined;
    const def = aiCatalog[id];

    if (!def) return;
    if (def.needsUrl && !url) { showToast("URL required for custom provider"); return; }
    // In edit mode the provider already has a saved key; an empty input
    // means "keep existing key" (backend treats key === "" as no-op).
    const isEditing = aiAddProvider.disabled && aiState.providers[id];
    const existingHasKey = isEditing && aiState.providers[id].hasKey;
    if (!def.localOnly && !key && !existingHasKey) {
      showToast("API key required");
      return;
    }

    aiAddSave.disabled = true;
    aiAddSave.textContent = "Saving…";
    const res = await chrome.runtime.sendMessage({ type: "aiSaveProvider", id, key, model, url });
    aiAddSave.disabled = false;
    aiAddSave.textContent = "Save";
    if (res?.ok) {
      showToast((isEditing ? "Updated " : "Saved ") + def.name);
      aiAddForm.style.display = "none";
      aiAddBtn.style.display = "";
      aiAddProvider.disabled = false;
      refreshSelect(aiAddProvider);
      await refreshAiSection();
    } else {
      showToast(res?.error || "Save failed");
    }
  });

  // ----- Memory settings -----

  const memoryAutoDistill   = document.getElementById("memory-auto-distill");
  const memoryModel         = document.getElementById("memory-model");
  const memoryRetain        = document.getElementById("memory-retain");
  enhanceSelect(memoryModel);
  enhanceSelect(memoryRetain);
  const memoryShowIndicator = document.getElementById("memory-show-indicator");
  const memoryResetBtn      = document.getElementById("memory-reset-btn");
  const memoryStatusEl      = document.getElementById("memory-status");

  function showMemoryStatus(msg, type) {
    if (!memoryStatusEl) return;
    memoryStatusEl.textContent = msg;
    memoryStatusEl.className = "settings-status " + (type || "");
    setTimeout(() => { memoryStatusEl.className = "settings-status"; }, 3000);
  }

  async function loadMemorySettings() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "memoryGetPrefs" });
      const p = res?.prefs || {};
      if (memoryAutoDistill) memoryAutoDistill.checked = p.autoDistill !== false;

      // Distillation-model dropdown: one option per saved provider, no
      // abstract "Gemini Flash" / "Active provider" wrappers. Stored
      // value is the provider id. If the saved id no longer matches a
      // provider (user removed it), we default the picker to the
      // currently-active provider so the UI matches what will run.
      if (memoryModel) {
        const ai = await chrome.runtime.sendMessage({ type: "aiGetProviders" });
        const cat = await chrome.runtime.sendMessage({ type: "aiGetCatalog" });
        const providers = ai?.providers || {};
        const catalog = cat?.catalog || {};
        const ids = Object.keys(providers).sort((a, b) =>
          (providers[b].addedAt || 0) - (providers[a].addedAt || 0)
        );
        memoryModel.innerHTML = "";
        if (ids.length === 0) {
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = "Add a provider first";
          memoryModel.appendChild(opt);
          memoryModel.disabled = true;
        } else {
          memoryModel.disabled = false;
          for (const id of ids) {
            const opt = document.createElement("option");
            opt.value = id;
            const name = catalog[id]?.name || id;
            const model = providers[id].model || "";
            opt.textContent = model ? `${name} · ${model}` : name;
            memoryModel.appendChild(opt);
          }
        }
        const stored = p.distillationModel;
        const valid = stored && providers[stored];
        memoryModel.value = valid ? stored : (ai?.active || ids[0] || "");
        refreshSelect(memoryModel);
      }

      const retain = typeof p.retainEpisodicDays === "number" ? p.retainEpisodicDays : 90;
      const opts = ["30", "90", "180", "0"];
      if (memoryRetain) memoryRetain.value = opts.includes(String(retain)) ? String(retain) : "90";
      if (memoryShowIndicator) memoryShowIndicator.checked = p.showInUi !== false;
    } catch (_) {}
  }

  async function saveMemoryPref(patch) {
    try {
      await chrome.runtime.sendMessage({ type: "memorySetPrefs", patch });
      showMemoryStatus("Saved.", "success");
      refreshMemoryIndicator();
    } catch (e) {
      showMemoryStatus("Save failed: " + (e?.message || e), "error");
    }
  }

  memoryAutoDistill?.addEventListener("change", () => saveMemoryPref({ autoDistill: !!memoryAutoDistill.checked }));
  memoryModel?.addEventListener("change",        () => saveMemoryPref({ distillationModel: memoryModel.value }));
  memoryShowIndicator?.addEventListener("change", () => saveMemoryPref({ showInUi: !!memoryShowIndicator.checked }));
  memoryRetain?.addEventListener("change", () => {
    const v = parseInt(memoryRetain.value, 10);
    saveMemoryPref({
      retainEpisodicDays: isNaN(v) ? 90 : v,
      retainThreadDays: isNaN(v) ? 180 : Math.max(v * 2, v),
    });
  });

  memoryResetBtn?.addEventListener("click", async () => {
    if (!confirm("Wipe ALL memory? (episodic + sub profiles + thread). History stays.")) return;
    await chrome.runtime.sendMessage({ type: "memoryResetAll" });
    showMemoryStatus("Memory reset.", "success");
    refreshMemoryIndicator();
  });

  // ----- Project (Promote-my-thing) -----

  const projectName     = document.getElementById("project-name");
  const projectUrl      = document.getElementById("project-url");
  const projectPitch    = document.getElementById("project-pitch");
  const projectAudience = document.getElementById("project-audience");
  const projectDo       = document.getElementById("project-do");
  const projectDont     = document.getElementById("project-dont");
  const saveProjectBtn  = document.getElementById("save-project-btn");
  const projectStatusEl = document.getElementById("project-status");

  function showProjectStatus(msg, type) {
    if (!projectStatusEl) return;
    projectStatusEl.textContent = msg;
    projectStatusEl.className = "settings-status " + (type || "");
    setTimeout(() => { projectStatusEl.className = "settings-status"; }, 3000);
  }

  // ----- Multi-project: picker + new/delete -----

  const projectPicker    = document.getElementById("project-picker");
  enhanceSelect(projectPicker);
  const projectNewBtn    = document.getElementById("project-new-btn");
  const projectDeleteBtn = document.getElementById("project-delete-btn");

  // "new" is the sentinel meaning "form is editing a brand-new project,
  // not yet persisted". Picker shows "+ New project" for this value.
  const NEW_PROJECT_VALUE = "__new__";

  function clearProjectForm() {
    if (projectName) projectName.value = "";
    if (projectUrl) projectUrl.value = "";
    if (projectPitch) projectPitch.value = "";
    if (projectAudience) projectAudience.value = "";
    if (projectDo) projectDo.value = "";
    if (projectDont) projectDont.value = "";
  }

  function fillProjectForm(p) {
    if (!p) { clearProjectForm(); return; }
    if (projectName) projectName.value = p.name || "";
    if (projectUrl) projectUrl.value = p.url || "";
    if (projectPitch) projectPitch.value = p.pitch || "";
    if (projectAudience) projectAudience.value = p.audience || "";
    if (projectDo) projectDo.value = (p.doList || []).join("\n");
    if (projectDont) projectDont.value = (p.dontList || []).join("\n");
  }

  async function populateProjectPicker(selectId) {
    if (!projectPicker) return;
    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    const ids = Object.keys(projects).sort((a, b) =>
      (projects[b].updatedAt || 0) - (projects[a].updatedAt || 0)
    );

    projectPicker.innerHTML = "";
    ids.forEach((id) => {
      const opt = document.createElement("option");
      opt.value = id;
      const p = projects[id];
      opt.textContent = (p.name || p.pitch || "(unnamed)") + (id === activeProjectId ? " ★" : "");
      projectPicker.appendChild(opt);
    });
    const newOpt = document.createElement("option");
    newOpt.value = NEW_PROJECT_VALUE;
    newOpt.textContent = ids.length === 0 ? "+ Create your first project" : "+ New project";
    projectPicker.appendChild(newOpt);

    const target = selectId || activeProjectId || (ids[0] || NEW_PROJECT_VALUE);
    projectPicker.value = ids.includes(target) ? target : (ids[0] || NEW_PROJECT_VALUE);
    refreshSelect(projectPicker);

    // Update Delete button enabled state.
    if (projectDeleteBtn) projectDeleteBtn.disabled = projectPicker.value === NEW_PROJECT_VALUE;
  }

  async function onProjectPickerChange() {
    const id = projectPicker.value;
    if (id === NEW_PROJECT_VALUE) {
      clearProjectForm();
      projectDeleteBtn.disabled = true;
      return;
    }
    const { projects = {} } = await chrome.storage.local.get("projects");
    fillProjectForm(projects[id] || null);
    projectDeleteBtn.disabled = false;
    // Switching in the picker also sets active — that's the user intent here.
    await chrome.storage.local.set({ activeProjectId: id });
    // Refresh option labels so the ★ moves.
    await populateProjectPicker(id);
  }

  projectPicker?.addEventListener("change", onProjectPickerChange);

  projectNewBtn?.addEventListener("click", () => {
    if (projectPicker) projectPicker.value = NEW_PROJECT_VALUE;
    clearProjectForm();
    projectDeleteBtn.disabled = true;
    setTimeout(() => projectName?.focus(), 0);
  });

  projectDeleteBtn?.addEventListener("click", async () => {
    const id = projectPicker.value;
    if (!id || id === NEW_PROJECT_VALUE) return;
    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    const name = projects[id]?.name || "this project";
    if (!confirm(`Delete "${name}"?`)) return;
    delete projects[id];
    // If we deleted the active one, point activeProjectId at another or clear.
    let nextActive = activeProjectId;
    if (activeProjectId === id) nextActive = Object.keys(projects)[0] || "";
    await chrome.storage.local.set({ projects, activeProjectId: nextActive });
    await populateProjectPicker(nextActive);
    if (projectPicker.value === NEW_PROJECT_VALUE) clearProjectForm();
    else {
      const refreshed = (await chrome.storage.local.get("projects")).projects || {};
      fillProjectForm(refreshed[projectPicker.value]);
    }
    showToast("Project deleted");
  });

  async function loadProjectSettings() {
    await populateProjectPicker();
    if (projectPicker && projectPicker.value !== NEW_PROJECT_VALUE) {
      const { projects = {} } = await chrome.storage.local.get("projects");
      fillProjectForm(projects[projectPicker.value] || null);
    } else {
      clearProjectForm();
    }
  }

  // Project import-from-URL
  const projectImportBtn = document.getElementById("project-import-btn");
  const projectImportStatus = document.getElementById("project-import-status");

  function showImportStatus(msg, type) {
    if (!projectImportStatus) return;
    projectImportStatus.textContent = msg;
    projectImportStatus.className = "settings-status " + (type || "");
  }

  projectImportBtn?.addEventListener("click", async () => {
    const url = (projectUrl?.value || "").trim();
    if (!url) { showImportStatus("Enter a URL first.", "error"); return; }

    projectImportBtn.disabled = true;
    const orig = projectImportBtn.textContent;
    projectImportBtn.textContent = "Reading…";
    showImportStatus("Fetching page and asking AI…");

    try {
      const res = await chrome.runtime.sendMessage({ type: "projectImportFromUrl", url });
      if (!res?.ok) {
        showImportStatus(res?.error || "Import failed.", "error");
        return;
      }
      // Import always starts a fresh project entry — never overwrites an
      // existing one. Switch the picker to "+ New" and fill the form;
      // user reviews and hits Save to persist.
      if (projectPicker) projectPicker.value = NEW_PROJECT_VALUE;
      if (projectDeleteBtn) projectDeleteBtn.disabled = true;
      const p = res.project;
      if (projectName) projectName.value = p.name || "";
      if (projectUrl) projectUrl.value = url;
      if (projectPitch) projectPitch.value = p.pitch || "";
      if (projectAudience) projectAudience.value = p.audience || "";
      if (projectDo) projectDo.value = (p.doList || []).join("\n");
      if (projectDont) projectDont.value = (p.dontList || []).join("\n");
      showImportStatus("Imported as a new project. Review and Save.", "success");
    } catch (e) {
      showImportStatus("Import failed: " + (e?.message || e), "error");
    } finally {
      projectImportBtn.disabled = false;
      projectImportBtn.textContent = orig;
    }
  });

  saveProjectBtn?.addEventListener("click", async () => {
    const pitch = (projectPitch?.value || "").trim();
    if (!pitch) { showProjectStatus("Pitch is required.", "error"); return; }
    const { projects = {} } = await chrome.storage.local.get("projects");
    const picked = projectPicker?.value || NEW_PROJECT_VALUE;
    const isNew = picked === NEW_PROJECT_VALUE || !projects[picked];
    const id = isNew
      ? ("proj_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6))
      : picked;
    const splitLines = (s) => (s || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const project = {
      id,
      name: (projectName?.value || "").trim(),
      url: (projectUrl?.value || "").trim(),
      pitch,
      audience: (projectAudience?.value || "").trim(),
      doList: splitLines(projectDo?.value),
      dontList: splitLines(projectDont?.value),
      createdAt: projects[id]?.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    projects[id] = project;
    // First-ever save also becomes active; subsequent saves keep whatever
    // was active (user can change via the picker).
    const { activeProjectId = "" } = await chrome.storage.local.get("activeProjectId");
    const nextActive = activeProjectId || id;
    await chrome.storage.local.set({ projects, activeProjectId: nextActive });
    await populateProjectPicker(id);
    showProjectStatus(isNew ? "Created." : "Saved.", "success");
  });

  // Plan / license-key UI removed — Pro status now comes from
  // webmatrices.com cookie auth (popup hard-gates on usage.isPaid at
  // boot). No local license keys, no daily-free-quota, nothing for the
  // user to type into Settings.

  // Personas: form was hidden by default in new layout — show on click.
  const personaToggleForm = document.getElementById("persona-toggle-form");
  const personaForm = document.getElementById("persona-form");
  enhanceSelect(document.getElementById("persona-kind"));
  const personaCancelBtn = document.getElementById("persona-cancel-btn");
  personaToggleForm?.addEventListener("click", () => {
    if (personaForm) personaForm.style.display = personaForm.style.display === "none" ? "" : "none";
  });
  personaCancelBtn?.addEventListener("click", () => {
    if (personaForm) personaForm.style.display = "none";
  });

  // Persona suggestions from memory
  const personaSuggestBtn    = document.getElementById("persona-suggest-btn");
  const personaSuggestStatus = document.getElementById("persona-suggest-status");
  const personaSuggestList   = document.getElementById("persona-suggest-list");

  function setSuggestStatus(msg, type) {
    if (!personaSuggestStatus) return;
    personaSuggestStatus.textContent = msg;
    personaSuggestStatus.className = "settings-status " + (type || "");
  }

  personaSuggestBtn?.addEventListener("click", async () => {
    personaSuggestBtn.disabled = true;
    const orig = personaSuggestBtn.textContent;
    personaSuggestBtn.textContent = "Thinking…";
    setSuggestStatus("Reading your sub memory and asking the AI…");
    personaSuggestList.innerHTML = "";

    try {
      // Pass current Reddit post comments if we have them — gives the
      // suggestor real voice samples from the thread the user is on.
      const currentPost = (lastPageData && Array.isArray(lastPageData.allComments) && lastPageData.allComments.length)
        ? {
            sub: lastPageData.subreddit || "",
            title: lastPageData.postTitle || "",
            comments: lastPageData.allComments.slice(0, 10),
          }
        : null;
      // Pass the current sub explicitly so the suggester knows which sub
      // to mine. Falls back to currentPost.sub inside the handler if not
      // provided.
      const currentSub = (subredditInput?.value || "").trim().replace(/^r\//, "").toLowerCase() || currentPost?.sub || "";
      const res = await chrome.runtime.sendMessage({ type: "personasSuggestFromMemory", currentPost, currentSub });
      if (!res?.ok) {
        setSuggestStatus(res?.error || "Couldn't suggest.", "error");
        return;
      }
      if (!res.personas?.length) {
        setSuggestStatus("No suggestions returned. Generate on more subs first.", "error");
        return;
      }
      setSuggestStatus(`Got ${res.personas.length} suggestions. Save the ones you like.`, "success");
      res.personas.forEach((p) => personaSuggestList.appendChild(buildSuggestedPersonaCard(p)));
    } catch (e) {
      setSuggestStatus("Failed: " + (e?.message || e), "error");
    } finally {
      personaSuggestBtn.disabled = false;
      personaSuggestBtn.textContent = orig;
    }
  });

  function buildSuggestedPersonaCard(p) {
    const card = document.createElement("div");
    card.className = "persona-suggest-card";

    const head = document.createElement("div");
    head.className = "persona-suggest-head";
    const name = document.createElement("span");
    name.className = "persona-suggest-name";
    name.textContent = p.name;
    head.appendChild(name);

    // Single-sub binding: each persona belongs to exactly one sub (the
    // one it was mined from). Show as a small chip with the tier badge.
    // Promote vs general is no longer a persona property — the
    // "Promote my thing" checkbox toggles intent independently.
    const fit = document.createElement("span");
    fit.className = "persona-suggest-fit";
    const tierLabel = p.tier ? ` · ${p.tier.toLowerCase()} tier` : "";
    fit.textContent = p.sub ? `r/${p.sub}${tierLabel}` : "";
    head.appendChild(fit);

    const actions = document.createElement("div");
    actions.className = "persona-suggest-actions";
    const saveBtn = document.createElement("button");
    saveBtn.className = "save";
    saveBtn.textContent = "Save";
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = "Saved";
      // New-shape persona: name + sub + 3 verbatim samples. The
      // description / age / interests / quirks / voice / styles fields the
      // legacy schema carried were the failure surface (fabricated
      // backstories leaked into the prompt), so they're gone.
      try {
        await addPersona({
          name: p.name,
          sub: p.sub || "",
          samples: Array.isArray(p.samples) ? p.samples : [],
        });
      } catch (e) {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
        showToast(`Couldn't save: ${e?.message || e}`);
        return;
      }
      // Refresh BOTH UIs that show personas: the inline dropdown chip row
      // on the Generate tab, and the persistent list in Settings. Without
      // the refresh, the persona is in storage but the user sees an empty
      // "No personas yet" panel because the list view never re-rendered.
      renderPersonaChips();
      refreshPersonaList();
      showToast(`Saved "${p.name}"`);
      // Fade + remove the suggested card so the user has ONE place to see
      // their personas. The same persona now lives in the Settings list
      // and the dropdown — no duplication, no confusion about "saved" vs
      // "shown above".
      card.style.transition = "opacity 200ms ease";
      card.style.opacity = "0";
      setTimeout(() => card.remove(), 220);
    });
    const dismissBtn = document.createElement("button");
    dismissBtn.textContent = "✕";
    dismissBtn.title = "Dismiss";
    dismissBtn.addEventListener("click", () => card.remove());
    actions.appendChild(saveBtn);
    actions.appendChild(dismissBtn);
    head.appendChild(actions);

    card.appendChild(head);

    // Sample comments ARE the persona now — surface them so the user can
    // judge the voice before saving. No more description / age / quirks /
    // voice-block fields; those were the failure surface that bled fake
    // backstories into prompts.
    if (Array.isArray(p.samples) && p.samples.length) {
      const samplesEl = document.createElement("div");
      samplesEl.className = "persona-suggest-samples";
      p.samples.forEach((s) => {
        const line = document.createElement("blockquote");
        line.className = "persona-suggest-sample";
        line.textContent = String(s || "");
        samplesEl.appendChild(line);
      });
      card.appendChild(samplesEl);
    }
    return card;
  }
});
