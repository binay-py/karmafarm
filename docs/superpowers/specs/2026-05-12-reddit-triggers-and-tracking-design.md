# KarmaFarm — Reddit Triggers, Submission Tracking, Promotion Mode

**Date:** 2026-05-12
**Status:** Approved design, awaiting implementation plan
**Scope:** Purely additive. Nothing in the existing extension is removed.

---

## 1. Purpose

KarmaFarm today lives entirely in the browser action popup. The user must click the extension icon, click "Read Reddit Page," wait, then generate. The popup is doing two jobs at once: it's the *entry surface* and the *power UI*.

This design adds a second entry surface — **in-Reddit trigger buttons** — and keeps the popup intact as the power UI. It also turns History into a real performance dashboard by tracking what actually gets posted and how it scores. Finally, it adds a strategic **Promotion mode** that reads each subreddit's rules before generating self-promotional content.

The existing manual flow (open popup → Read Page → generate) continues to work unchanged.

---

## 2. The three big features

1. **In-Reddit triggers** — split-button dropdowns next to Reddit's own Post / Comment / Reply controls.
2. **Submission tracking** — full lifecycle (intent → generated → posted → scored) recorded to History.
3. **Promotion mode** — subreddit-rules-aware generation that promotes a user-defined "project" in a chosen style (Subtle / Story / Direct / Question), with auto-downgrade when the sub forbids self-promo.

Plus a small list of **UI symmetry fixes** in the existing Generate tab.

---

## 3. Architecture

Three surfaces; clear ownership:

| Surface | Responsibility |
|---------|----------------|
| `content.js` (Reddit page) | Inject triggers; stash intent; observe submission; write back to Reddit's form |
| `background.js` | Open popup with intent; fetch subreddit rules; score-poll via `chrome.alarms` |
| `popup` | Existing UI intact + new "intent banner" on Generate tab + new History fields + new Settings → Your Project |

### 3.1 End-to-end flow

```
                              REDDIT PAGE
   ┌────────────────────────────────────────────────────────────┐
   │  Submit page   │  Post permalink   │  Per-comment row      │
   │  ┌──────────┐  │  ┌────────────┐   │  ┌──────────────────┐ │
   │  │ Post via │  │  │ Comment via│   │  │ Reply via        │ │
   │  │ KarmaFarm│  │  │ KarmaFarm  │   │  │ KarmaFarm      ▼ │ │
   │  └────┬─────┘  │  └─────┬──────┘   │  └─────┬────────────┘ │
   │       │        │        │          │        │              │
   │   ▼ menu       │   ▼ menu          │   ▼ menu              │
   │  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐│
   │  │ With context │  │ With context │  │ With context       ││
   │  │ Promote mine │  │ Promote mine │  │ Promote mine       ││
   │  └──────┬───────┘  └──────┬───────┘  └─────┬──────────────┘│
   └─────────┼─────────────────┼────────────────┼───────────────┘
             │                 │                │
             ▼                 ▼                ▼
       ┌─────────────────────────────────────────────────┐
       │ content.js: stash INTENT in storage.session     │
       └────────────────────────┬────────────────────────┘
                                ▼
       ┌─────────────────────────────────────────────────┐
       │ background: chrome.action.openPopup()           │
       │  + (if promote) fetch r/<sub>/about/rules.json  │
       └────────────────────────┬────────────────────────┘
                                ▼
       ┌─────────────────────────────────────────────────┐
       │ POPUP — Generate tab                            │
       │   reads intent → shows banner → auto-fills      │
       │   mode/subreddit/topic/focused-comment          │
       │   user picks tone/persona/style → Generate      │
       │   picks one of 3 → "Use this"                   │
       └────────────────────────┬────────────────────────┘
                                │ writes back via existing simulateInput()
                                ▼
       ┌─────────────────────────────────────────────────┐
       │ content.js: MutationObserver waits for          │
       │   newly-rendered comment authored by user       │
       │   → captures finalContent + t1_xxx + permalink  │
       │   → POST to background → save to history        │
       └────────────────────────┬────────────────────────┘
                                ▼
       ┌─────────────────────────────────────────────────┐
       │ background: poll <permalink>.json on cadence    │
       │   update score over time                        │
       └─────────────────────────────────────────────────┘
```

### 3.2 Intent shape

```js
// chrome.storage.session: { activeIntent: <Intent> }
Intent = {
  intentId: uuid,
  createdAt: timestamp,
  mode: "post" | "comment" | "reply",
  flavor: "context" | "promote",
  subreddit: string,
  pageUrl: string,
  postTitle?: string,
  postBody?: string,
  parentComment?: { author: string, text: string, redditId: string },
  rules?: SubredditRules,  // populated by background if flavor=promote
}
```

`storage.session` clears when the browser closes. Intents are ephemeral — they live only long enough to bridge content-script and popup.

### 3.3 Mode taxonomy

Three names for related-but-distinct concepts. Resolved as follows:

- **Generate tab's mode bar** in the popup stays `Titles | Post | Comment` (unchanged from today).
- **Intent**'s `mode` is `post | comment | reply`. When a `reply` intent reaches the popup, the Generate tab auto-switches to `Comment` mode and pre-selects the focused comment in the comment picker — the existing in-popup affordance for replying.
- **HistoryEntry**'s `mode` is the union `titles | post | comment | reply` so we can distinguish "top-level comment" from "reply to comment" in History display. Filter pills in v1 do not gain a new "Replies" pill — `reply` entries appear under the existing `Comments` filter.

### 3.4 History record shape

```js
// chrome.storage.local: { history: [HistoryEntry] }
HistoryEntry = {
  id: uuid,
  createdAt: timestamp,
  source: "popup" | "trigger",     // entry path
  status: "draft" | "posted" | "removed",
  mode: "titles" | "post" | "comment" | "reply",
  flavor: "context" | "promote",
  subreddit: string,
  tone?: string,
  personaId?: string,

  // generation artifact
  generatedContent: string,

  // present only after submission
  finalContent?: string,
  redditId?: string,            // "t1_xxx" or "t3_xxx"
  permalink?: string,
  postedAt?: timestamp,

  // promotion-specific
  promoStyle?: "subtle" | "story" | "direct" | "question",
  promoProjectSnapshot?: ProjectSnapshot,  // copy at time of post

  // score
  score?: number,
  scoreHistory?: Array<{ score: number, t: timestamp }>,
  lastScoredAt?: timestamp,
  scorePollingState?: "active" | "complete" | "paused",
}
```

`source: "popup"` entries already exist today and remain unchanged in shape for the legacy fields. New fields are optional and only populated for entries that complete the submission loop (either via the existing "Post to Reddit" button or via the new Reddit triggers).

### 3.5 Project shape (for promotion mode)

```js
// chrome.storage.local: { projects: { [id]: Project }, activeProjectId: id }
Project = {
  id: uuid,
  name: string,
  url?: string,
  pitch: string,             // one-line value prop
  audience?: string,         // "indie hackers, founders"
  doList?: string[],         // "always mention free tier"
  dontList?: string[],       // "don't be pushy", "don't compare to X"
  createdAt: timestamp,
}
```

V1 ships with a single project (`activeProjectId` always set, projects map has one entry). Data shape supports many later with no migration.

---

## 4. In-Reddit triggers — injection details

### 4.1 Injection points

| Page type | Selector strategy | Trigger label |
|-----------|-------------------|---------------|
| `/r/<sub>/submit/?type=TEXT` | Find Reddit's Post submit button → inject sibling | `Post via KarmaFarm ▼` |
| `/r/<sub>/comments/<id>/...` top-level composer | Find the "Join the conversation" composer → inject below its toolbar | `Comment via KarmaFarm ▼` |
| Per-comment reply composer (when user clicks Reddit's Reply on a comment) | Find the opened composer → inject next to Reddit's submit | `Reply via KarmaFarm ▼` |

Each trigger is a split-button: clicking the body uses default flavor (With context); clicking the chevron opens a 2-item menu (With context / Promote my thing).

### 4.2 Idempotency and SPA navigation

Reddit is an SPA — `pushState` does not fire reloads. Inject via a `MutationObserver` rooted on `document.body` (with a debounced handler) that:

1. Re-checks the URL pattern on each batch.
2. Removes orphaned triggers (parent removed from DOM).
3. Skips injection if `[data-kf-trigger]` is already present in the target slot.

Use `data-kf-trigger` attribute on injected nodes for identification.

### 4.3 Compatibility surface

- **Old Reddit** (`old.reddit.com`) — separate selectors, separate trigger styling that matches old.reddit's aesthetic.
- **New Reddit / shreddit** — primary target; reuse the shadow-DOM walking already established in `content.js:170-187`.
- **Mobile web** — out of scope for v1 (Chrome extensions on mobile are limited anyway).

### 4.4 Visual style

Triggers use the existing KarmaFarm orange (`var(--accent)`) but with reduced visual weight so they don't clash with Reddit's own primary CTAs. They sit *next to* Reddit's button, not in place of it. Both light and dark Reddit themes are supported (detect via `prefers-color-scheme` or by reading body class).

---

## 5. Popup changes

### 5.1 What stays exactly the same

- Header (logo, settings, theme toggle).
- Tabs: Generate / Discover / History / More.
- Generate tab's mode bar (Titles / Post / Comment), Read Page button, comment picker, advanced options (tone, persona, bulk), subreddit favorites, quick reactions, results, regenerate/refine.
- Discover tab.
- More tab (persona CRUD).
- All keyboard shortcuts, all existing storage keys.

### 5.2 What's added

**Intent banner** at the top of the Generate tab, visible only when `chrome.storage.session.activeIntent` is set:

```
┌─────────────────────────────────────────────────────┐
│ ▸ Replying to u/TheRadiantRover in r/buildinpublic │
│   "their original comment text…"             [×]   │
└─────────────────────────────────────────────────────┘
```

When the banner is dismissed, the intent is cleared and the user is back in the normal manual flow.

**Style toggle** as a new row inside the existing **Advanced Options** panel (between the tone/persona grid and the bulk toggle):

```
Style:  ( ) With context   ( ) Promote my thing
```

`Promote my thing` is PRO-gated; clicking it when not PRO shows the existing upgrade modal.

**History tab** gains new columns:
- Score chip (with sparkline if `scoreHistory.length > 1`).
- Status chip (`Draft` / `Posted` / `Removed`).
- "View on Reddit" link (if `permalink` present).
- Edit-distance % (between `generatedContent` and `finalContent`) — small inline indicator.
- Filter pills extend: `All / Drafts / Posted / Promo`.

**Settings → Your Project** (new section in `options/options.html`, the existing full-settings page):
- Name, URL, pitch (required), audience, do-list, don't-list.
- A read-only preview chip appears in the popup's More tab so users can see the active project without leaving the popup.

### 5.3 What's modified

The 5 UI symmetry issues in the existing Generate tab:

1. **Subreddit row** — integrate the favorite-star as an inline button inside the input's right edge (like a search-clear icon). Remove the separate `icon-action` element from the row entirely.
2. **Options grid** — move the `PRO` badge inline with the persona dropdown's label (`<select>` first option or adjacent inline span), not floating below. Ensure both columns share equal min-height.
3. **Reply UX** — covered by the broader Reddit-triggers architecture. The existing in-popup auto-switch to Comment mode on a comment permalink is preserved.
4. **Topic textarea** — set `resize: none`, bump `rows` from 2 to 4, style scrollbar (`scrollbar-width: thin; scrollbar-color: var(--border) transparent`) so the focus-ring orange doesn't bleed into the scroll track.
5. **Bulk mode row** — align the PRO badge to the checkbox label baseline; fix the floating gap with a consistent `gap` and `align-items: baseline`.

---

## 6. Submission tracking

### 6.1 Detection

A `MutationObserver` rooted on the comments section watches for nodes matching the existing comment selectors (`shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]` — `content.js:296`) where the `author` attribute equals the `loggedInUser` captured from the page.

When a new such node appears within a short window (~30 seconds) after Reddit's submit button was clicked **and** there's an active intent in `storage.session`, we capture:

- The node's `t1_xxx` ID → `redditId`.
- The body text → `finalContent`.
- `<page-url>#<comment-id>` → `permalink`.
- `Date.now()` → `postedAt`.

Both auto-submit (KarmaFarm clicked the button) and manual-submit (user clicked Reddit's button after editing) are caught by the same observer — observation is on the rendered comment, not on the click event.

### 6.2 Captured at click time (separately)

To pair `generatedContent` with `finalContent` even when the user edits before submitting, we additionally listen for clicks on Reddit's submit button (delegated listener on document) and snapshot the editor's current text at click time. This snapshot is the `finalContent` candidate and is reconciled with the MutationObserver result.

### 6.3 What about generations that never get posted

If no matching new comment appears within the 30s window after a generation, the entry remains `status: "draft"`. Drafts are kept in History but excluded from default filter views (filter pill `Drafts` shows them). Auto-purge drafts older than 30 days on each popup open.

### 6.4 Popup-only flows

The existing "Post to Reddit" button in the popup (which uses `simulateInput` + `clickSubmit`) is wired into the same tracking pipeline. No special-casing — it generates a click on Reddit's button, MutationObserver picks up the resulting comment, entry transitions to `posted`.

---

## 7. Score polling

### 7.1 Cadence

Scheduled via `chrome.alarms`:

| When | Cadence |
|------|---------|
| 0 → 24h after `postedAt` | every 6 hours (poll at +1h, +6h, +12h, +18h, +24h) |
| 1 → 7 days after `postedAt` | daily |
| > 7 days | on-demand only (popup open + manual refresh button) |

After the active window closes, `scorePollingState` becomes `complete`.

### 7.2 Fetch

```
GET https://www.reddit.com/comments/<post_id>/_/<comment_id>.json
```

Parse `data.children[0].data.score`. No auth required. Public data only.

Detect `removed` / `deleted` body → set `status: "removed"`, halt further polling.

### 7.3 Rate limit hygiene

Single alarms timer; batch all due entries into one fetch cycle. Add small jitter (±10 min) to daily polls to avoid all users polling on the same wall-clock minute. Cap polls per browser-launch at 50 (typical user will be well under).

---

## 8. Promotion mode

### 8.1 Trigger

Two entry paths land on the same flow:

- Reddit trigger menu → "Promote my thing"
- Popup Generate tab → Style toggle set to "Promote my thing"

Both set `intent.flavor = "promote"` and require an active `Project` to be configured. If no project, show inline prompt "Set up Your Project first" with a link to Settings.

### 8.2 Subreddit rules

Before generation, `background.js` fetches:

```
GET https://www.reddit.com/r/<sub>/about/rules.json
```

Caches per-sub for 24h in `chrome.storage.local` (`subRulesCache`).

The popup's promote view shows:

- Rule summary (collapsed by default).
- A heuristic flag list. Any rule whose `description` matches `/self[\s-]?promot|advertising|advertis|spam|9:1|9-1/i` is highlighted in red.

### 8.3 Style options

```
Subtle   — problem-first story, product mentioned offhand near the end
Story    — personal journey post; product is the outcome, not the subject
Direct   — clearly self-promo but value-led, no fluff
Question — ask a genuine question the product naturally answers
```

### 8.4 Soft-block on Direct + restrictive rules

If user picks `Direct` AND `subRulesCache` contains a flagged rule, generation is soft-blocked with this dialog:

> *"r/<sub> forbids self-promotion. Switch style to:*
>  *[Subtle] or [Story]*
>  *to continue, or [Override anyway] (risk of removal/ban)."*

`Override anyway` is logged in History as `promoStyle: "direct", overrodeRules: true` so users can later audit their own behavior.

### 8.5 Prompt construction

The generation prompt for promote mode appends:

1. Active project's `pitch`, `audience`, `do`, `don't`.
2. Subreddit rules (full text, capped at 2KB).
3. Hard constraint: "*Output must respect the rules above. If any rule conflicts with promoting the project, prefer the rule.*"
4. Style guidance for the chosen style.

### 8.6 PRO gating

`flavor: "promote"` is PRO-only. Free users see the option but get the upgrade modal on click. With-context generation remains free.

---

## 9. Backward compatibility

- All existing `chrome.storage.local` keys (`history`, `personas`, `templates`, etc.) preserved as-is.
- New keys (`projects`, `activeProjectId`, `subRulesCache`, `intentLog`) live alongside.
- New optional fields on `HistoryEntry` are absent on old entries; UI must render gracefully when missing (use `??` fallbacks, hide score chip if no `score`, etc.).
- A small **migration on first launch** of the new version: existing history entries get `source: "popup", status: "posted"` set if they were generated via the old "Post to Reddit" path (best-effort heuristic: check whether a `permalink` field already exists), else `status: "draft"`. No destructive changes.

---

## 10. Phasing

These are sequenced so each phase is independently shippable and the loop closes early on a single surface before fanning out.

| Phase | Scope |
|-------|-------|
| **0 — UI fixes** | The 5 symmetry issues in Generate tab. No new features. |
| **1 — Triggers MVP (submit page only)** | Inject `Post via KarmaFarm` on submit pages, intent passing, popup reads intent + shows banner, Generate tab auto-fills, existing write-back used. Validates the whole loop on one surface. |
| **2 — Comment + Reply triggers** | Add the other two injection points. Same plumbing. |
| **3 — Submission tracking** | MutationObserver, `finalContent` capture, History pipeline, new History UI columns. |
| **4 — Promotion mode** | Settings → Your Project, rules fetch + cache, style toggle, soft-block, PRO gating. |
| **5 — Score polling** | `chrome.alarms` + JSON fetch + score history display + sparkline. |

---

## 11. Non-goals (v1)

- Mobile browser support.
- Multiple simultaneous projects (data model supports it; UI doesn't surface it).
- Cross-posting same content to N subreddits via triggers (the popup already has a `bulk` toggle and a `cross-post` button for this).
- OAuth-authenticated Reddit API access. We use public JSON endpoints only.
- Analytics dashboards beyond the per-entry score + simple aggregates already in the History tab.

---

## 12. Risks and mitigations

| Risk | Mitigation |
|------|------------|
| Reddit redesign breaks trigger injection | Inject only buttons (small surface). Define injection selectors in one central `selectors.js` module so updates are localized. Add a graceful no-op fallback when injection target isn't found. |
| `chrome.action.openPopup()` user-gesture requirement | The trigger click *is* a user gesture, so this works. Fallback: if it fails (older Chrome / Firefox edge), show a Reddit-page toast: "Click the KarmaFarm icon to continue" and intent stays in session storage for pickup. |
| Reddit policy concerns about modifying the UI | Triggers are clearly third-party, branded, and don't impersonate Reddit features. They sit beside Reddit's controls, not in place of them. |
| Score polling rate-limits | Public JSON endpoints with batched fetches + jitter + per-launch cap should stay well under any practical limit. |
| Users promoting against subreddit rules | Soft-block on Direct + flagged rule. Log `overrodeRules: true` so users can audit themselves. |
| Storage growth from score history | Cap `scoreHistory` to 30 points per entry; older points get downsampled. |

---

## 13. Open questions deferred to implementation

These don't change the design but need decisions during build:

- Exact CSS approach for trigger styling (CSS-in-JS vs adopted stylesheet vs shadow DOM).
- Settings page location for "Your Project" — extend existing `options/options.html` or add a section to More tab.
- Reuse of the existing `simulateInput` write-back vs adding a thin abstraction for both new and old reddit.
- Score sparkline rendering (inline SVG vs Canvas) — driven by what already exists in `performance-charts`.

---

## 14. Acceptance criteria

The feature set is complete when:

1. Clicking `Post via KarmaFarm` on a submit page opens the popup, fills subreddit + title context, generates, and writes back. **End-to-end loop works on submit page.**
2. Same loop works on top-level commenting (post permalink).
3. Same loop works on per-comment reply.
4. After submission, the resulting comment/post appears in History with `status: "posted"` and a `permalink`.
5. Within 6h, the History entry shows a score.
6. With a Project configured, "Promote my thing" generates content that references the project and respects the subreddit rules (verifiable by inspecting the prompt sent to the model and the model output).
7. Direct style + a self-promo-forbidding sub is soft-blocked with the dialog described in §8.4.
8. All existing flows — opening popup manually, Read Page, Generate, Discover, History, More — work exactly as before.
9. The 5 UI symmetry issues in the Generate tab are visibly fixed.
