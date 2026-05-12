# Memory management — design spec

Date: 2026-05-12
Status: design / not yet implemented

## Goal

KarmaFarm currently treats every generation as a fresh request. The
extension reads the current Reddit page, fetches today's hot posts (as of
the recent `fetchHotPosts` work), and asks the LLM to produce content.
Nothing is *remembered* across generations. Each call re-discovers what
already-shipped attempts have taught us about a subreddit's voice.

The user's success metric is **maximize output quality, minimize clicks
to get there**. To do that we need:

1. A persistent, per-subreddit knowledge layer ("sub profile") that
   accumulates what we've learned about the community — voice, what
   works, what fails — and gets injected into the prompt automatically.
2. Thread continuity — when the user re-visits a Reddit post they've
   already engaged with through the extension, we should remember what
   we said and avoid repeating ourselves.
3. Token-efficient retrieval. The LLM should not see raw history; it
   should see a small, dense, structured profile.

No new clicks. No new modes. The user experience stays "type intent →
Generate"; the output quality improves silently over time.

## Out of scope

- Vector embeddings / semantic search. chrome.storage doesn't store
  vectors well, no backend is in scope, and per-sub bucketing already
  provides enough relevance.
- Cross-device / cross-browser sync.
- Global "user style" profiling (across all subs). Stays per-sub
  in P1–P4; can be added if data shows it's valuable.
- External API calls per event. Distillation is rate-bounded.
- Backend service. Everything is client-side in the extension.

## Architecture overview

```
                                ┌──────────────────────┐
   User clicks "Generate"  ───▶ │  handleGenerate()    │ ─┐
                                │  (background.js)     │  │
                                └──────────────────────┘  │
                                                          ▼
                ┌────────────────────────────────────────────────────────┐
                │  Retrieval                                              │
                │   - load subProfiles[sub]                               │
                │   - load threadMemory[postId]      (if on a post page)  │
                │   - already loads: hotPosts, subRules, pageContext      │
                └────────────────────────────────────────────────────────┘
                                                          │
                                                          ▼
                ┌────────────────────────────────────────────────────────┐
                │  buildPrompt(): prepend SUB MEMORY + THREAD CONTINUITY │
                │  blocks to the existing prompt structure.              │
                └────────────────────────────────────────────────────────┘
                                                          │
                                                          ▼
                                                  ┌──────────────┐
                                                  │   callLLM    │
                                                  └──────────────┘
                                                          │
                                                          ▼
                ┌────────────────────────────────────────────────────────┐
                │  After response → write episodicMemory[entry]          │
                │  → maybe trigger distillSubProfile(sub) (every N or 24h)│
                └────────────────────────────────────────────────────────┘
                                                          │
                                                          ▼
                ┌────────────────────────────────────────────────────────┐
                │  distillSubProfile (background, async)                  │
                │    reads last 30 episodic events + hotPosts + rules    │
                │    + prior profile                                      │
                │    → Gemini Flash → structured JSON → merge → save      │
                └────────────────────────────────────────────────────────┘
```

## Storage layers

All four live in `chrome.storage.local`. Total combined budget at full
saturation: ~3-5 MB (well under the 10 MB default cap; no need for
`unlimitedStorage` permission).

### `episodicMemory` — append-only event log

One row per `generate` call. Powers distillation; not directly shown
in the UI (the existing `history` array remains the user-facing list).

```ts
type EpisodicEvent = {
  id: string;                    // 'ep_<ts>_<rand>'
  ts: number;
  sub: string;                   // lowercase, no r/ prefix
  mode: 'titles' | 'post' | 'comment' | 'fullpost';
  intent: string;                // the user's free-form intent (<=200 chars stored)
  pageContextHash: string;       // sha1 of the scraped page string (for dedupe)
  pageContextSummary: string;    // 1-line LLM-trimmed digest of page context (~100 chars)
  hotPostsTitles: string[];      // top 5 hot-post titles cached at this generation
  output: string;                // first 500 chars of the LLM output
  tone: string;
  personaId: string | null;
  threadId: string | null;       // links to threadMemory if user was on a post page
  posted: { url: string; ts: number } | null;
  userUpvotes: number | null;    // user-entered, optional ground-truth signal
};
```

Cap: 2000 entries total. Eviction policy: when the global cap would be
exceeded by a new write, evict oldest entries from the sub that has the
MOST events first (proportional eviction). Each sub keeps a floor of 30
recent events even under pressure, until the floor itself sums to >=
the global cap (at which point the oldest events globally are evicted
regardless of sub). This prevents one high-traffic sub from starving
infrequently-used subs while keeping the math feasible — 60 subs × 30 =
1800, leaving ~200 headroom above the floor for active subs.

### `subProfiles` — distilled per-subreddit knowledge

The output of every distillation pass. This is what gets prepended to
the LLM prompt on every generate.

```ts
type SubProfile = {
  sub: string;
  updatedAt: number;
  generationCount: number;       // how many episodic events fed this
  writingStyle: {
    tone: string[];              // ['casual', 'self-deprecating']
    voice: string;               // 'first-person, lowercase'
    lengthRange: {
      post: [number, number];    // [180, 420] words
      comment: [number, number]; // [1, 4] sentences
    };
    formality: 'low' | 'medium' | 'high';
  };
  whatWorks: Array<{ pattern: string; confidence?: number }>;
  whatFails: Array<{ pattern: string; confidence?: number }>;
  openerPatterns: string[];      // e.g. ['personal context first line', 'hot take']
  viralFormulas: Array<{ name: string; structure: string }>;
  bannedPhrases: string[];
  communityTaboos: string[];
};
```

Each category is a SHORT list (5-10 items max). Distillation is
instructed to keep entries specific ("specific revenue numbers in
title", not "be authentic"). No free-form summary blob; everything is
inspectable + editable as discrete items.

### `threadMemory` — per-Reddit-post conversation continuity

Keyed by Reddit's `name` field (`t3_<id>` for posts). One entry per
post the user has engaged with through the extension.

```ts
type ThreadMemoryEntry = {
  post: {
    title: string;
    url: string;                 // permalink
    sub: string;
    author: string;
  };
  firstSeenAt: number;
  lastVisitedAt: number;
  interactions: Array<{
    commentId: string | null;    // 't1_<id>' or null if replying to OP
    parentChain: string[];       // up to 3 parent comments, each 300 chars max
    userGenerated: string;       // the reply we made for them, 800 chars max
    postedToReddit: boolean;
    postedUrl?: string;
    ts: number;
  }>;
};
```

Cap: 200 threads. Eviction by `lastVisitedAt` ascending. Each
interaction list is capped at 20 entries per thread (re-replying to the
same thread 20+ times is the edge case we trade off).

### `memoryPrefs` — user settings

```ts
type MemoryPrefs = {
  autoDistill: boolean;           // default true
  distillationModel: 'gemini-flash' | 'primary';  // default 'gemini-flash' (fallback)
  retainEpisodicDays: number;     // default 90 (older events purged)
  retainThreadDays: number;       // default 180
  showInUi: boolean;              // default true; hide the Sub Memory section if off
};
```

## Distillation pipeline

The single LLM-driven process that turns raw events into structured
sub profiles.

### Trigger

`maybeDistill(sub)` runs in `background.js` after every `generate`
that produced output. It checks:

1. `memoryPrefs.autoDistill === true`
2. Number of new episodic events for `sub` since last distillation `≥ 10`
3. **OR** wall-clock time since last distillation `≥ 24h`

If conditions met → enqueue. A single Promise gate prevents concurrent
distillations of the same sub. A `chrome.alarms.create('memory.daily.catchup', { periodInMinutes: 24*60 })`
also fires `maybeDistill()` for every sub with stale profiles, covering
the low-traffic case.

Manual trigger: `chrome.runtime.sendMessage({type:'distillSubProfile',sub})`
from the UI's "Update now" button.

### Inputs

Per pass, the distillation prompt is built from:

- **30 most recent episodic events** for the sub
- **Current `hotPostsCache[sub]`** (top 10 hot posts — these are
  community-validated examples of what works)
- **`subRulesCache[sub]`** (negative signal: rule-violating patterns)
- **Existing `subProfiles[sub]`** (so the LLM refines rather than
  resets — important for stability)
- **Any user-edited overrides** from the UI (treated as sacred — not
  overwritten by distillation)

### Distillation prompt (concrete sketch)

```
You're a Reddit community analyst building a profile for r/{sub}.

INPUTS:
- Recent hot posts that succeeded on this sub (titles + bodies):
  {hotPosts formatted}
- Recent generations the user produced for this sub:
  {episodic events condensed}
- Subreddit rules:
  {rules}
- Existing community profile (refine — don't reset):
  {prior subProfile as JSON}
- User's pinned edits (preserve EXACTLY):
  {pinned items}

OUTPUT a JSON object with EXACTLY these keys:
  writingStyle, whatWorks, whatFails, openerPatterns,
  viralFormulas, bannedPhrases, communityTaboos

RULES:
- Be specific. "underdog founder narrative" > "be authentic".
- 5-10 items per list. Quality over quantity.
- For each item in whatWorks / whatFails, include `confidence` 0.0-1.0
  reflecting how strong the signal is.
- DO NOT contradict the user's pinned edits.
- If the existing profile has good items, keep them — only replace
  ones that the new data contradicts.

OUTPUT ONLY the JSON. No prose, no markdown fences.
```

### Model selection

```
distillationModel resolution:
  if memoryPrefs.distillationModel === 'gemini-flash'
     and dualAiEnabled and geminiKey is set:
       use Gemini 2.0 Flash (existing callGemini path)
  else:
       use the primary LLM
```

Gemini Flash is the recommended default — cheap, fast, structured-JSON
mode supported. Failure paths fall back gracefully:

- 401/403 (bad key) → mark `lastDistillationError`, skip this run,
  keep existing profile.
- 429 (rate-limited) → exponential backoff (next run in 1h instead of
  the usual cadence).
- Empty / malformed JSON → parse failure logged; profile untouched;
  one retry permitted then give up for this cycle.

### Merge strategy

```
mergeProfiles(prior, fresh):
  - for each category list (whatWorks, etc.):
    - items pinned by the user → kept verbatim
    - items in fresh AND prior → keep fresh's confidence (it's newer data)
    - items only in fresh → add
    - items only in prior → keep, but decay confidence by 0.1
      (so stale patterns slowly fade)
  - cap each list at 10 items, dropping lowest confidence first
```

## Retrieval at generate time

The existing `handleGenerate` in `background.js` gets two new
pre-prompt steps and one post-prompt step.

**Before `buildPrompt`:**

1. Load `subProfiles[sub]` (null if first generate for this sub).
2. If `data.threadId` is set (popup passes it when the user is on a
   Reddit post), load `threadMemory[threadId]`.

**During `buildPrompt`:**

3. Prepend two blocks to the existing prompt structure:

```
=== SUB MEMORY (r/<sub>, learned from <N> past generations) ===
TONE: casual, self-deprecating · lowercase first-person
LENGTH: 180-420 words for posts; 1-4 sentences for comments
WHAT WORKS:
  · underdog founder narrative
  · specific revenue numbers in title
WHAT FAILS:
  · corporate jargon (synergy, leverage)
  · generic advice without specifics
OPENERS THAT LAND: personal context, hot take, question
VIRAL FORMULAS: rant + lesson (anger → realization → tactical advice)
BANNED PHRASES: "At the end of the day", "As an AI"
COMMUNITY TABOOS: self-promotion in title, MLM
=== END SUB MEMORY ===

=== THREAD CONTINUITY (this thread, your prior turns) ===
Post: "Karma is the most useless thing..."
Your prior replies in this thread:
  1. To u/janedev (this comment exists): "totally agreed, the karma gate is..."
  2. To u/perfnerd (this comment exists): "the cold-start was brutal..."
DO NOT repeat what you've already said. Build, don't echo.
=== END THREAD CONTINUITY ===
```

If the sub profile doesn't exist yet → block is omitted (no awkward
"learned from 0 generations"). Same for thread memory.

**After response:**

4. Write the episodic event.
5. Call `maybeDistill(sub)`.

### Token budget per generate

| Block | Tokens (approx) |
|---|---|
| Sub memory | 200-350 |
| Thread continuity (when present) | 100-300 |
| Hot posts (existing) | 400-500 |
| Page context (existing, capped at 3k chars) | 700-900 |
| User intent + prompt scaffold | 200-400 |
| **Total injection** | **~1.5k tokens** |

Compare against a naive "send raw history" approach which would be
10k+ tokens of past output. **Memory makes prompts smaller, not
larger.**

## UI / UX integration (the user's stated priority)

Two principles:
- **Default flow = zero new clicks.** Distillation is silent. Retrieval
  is automatic. The user's existing "type → Generate" stays unchanged.
- **Inspectability is opt-in.** The user can open a Sub Memory panel
  if they want to see / edit what we learned — but they never have
  to.

### 1. Silent integration (the happy path)

The user does nothing differently. The popup looks identical. The
ONLY observable change after a few generations:

- Output quality improves visibly for subs they use often.
- A subtle one-line indicator above the Generate button when sub
  memory is active: **"📚 Using memory from 12 prior posts in r/startups"** —
  small, dismissible, can be turned off in settings.

When on a Reddit post the user has touched before:

- The topic-peek shows a small badge: **"↩ 2 prior replies in this thread"**.
- Clicking it expands to show those replies inline so the user knows
  what was said.

### 2. Sub Memory panel (under History tab)

A third section in the History tab, after the existing stats + recent
generations. One card per sub the system has profiled. Each card:

```
┌─ r/startups · 47 generations · updated 2h ago ──── [Update now] [↓] ─┐
│  TONE:           casual, self-deprecating, lowercase                  │
│  WHAT WORKS:                                                          │
│    · underdog founder narrative                          [pin][edit][✕]│
│    · specific revenue numbers in title                   [pin][edit][✕]│
│  WHAT FAILS:                                                          │
│    · corporate jargon                                    [pin][edit][✕]│
│  OPENERS THAT LAND: …                                                 │
│  BANNED PHRASES: …                                                    │
│                                                                       │
│  [Clear memory for r/startups]                                        │
└───────────────────────────────────────────────────────────────────────┘
```

- **[pin]**: marks an item as user-curated; distillation can never
  change or remove a pinned item.
- **[edit]**: inline edit, click to type.
- **[✕]**: delete this item (one-shot; the next distillation may
  re-derive it).
- **[Update now]**: triggers `distillSubProfile(sub)` immediately,
  shows a small spinner on the card.
- **[↓]**: expand/collapse the card.

Per-card collapse state is remembered.

### 3. Settings (under the existing Settings page)

Three toggles, default sensible:

- `Auto-update memory` — default ON. Off = distillation only happens
  manually.
- `Distillation model` — dropdown: Gemini Flash (fastest, recommended)
  / Primary LLM. Default Flash.
- `Forget after` — slider: 30 days / 90 days / 180 days / never.
  Default 90 days. Episodic events + thread memory older than this
  get purged.
- `Show memory indicator above Generate button` — default ON. Off =
  retrieval still happens, just no UI hint.

A "Reset all memory" button with a confirm dialog. Wipes
`episodicMemory` + `subProfiles` + `threadMemory`. Doesn't touch
`history`.

### 4. The single decision the user sees during a generate

If sub memory + thread continuity are both active, and the
hot-posts fetch succeeds, the user might notice a tiny "memory-on"
indicator. Otherwise the UI is unchanged. Zero new buttons in the
default flow. **Every click saved.**

## Edge cases (pinned)

| Case | Behavior |
|---|---|
| First-ever generate on a sub | No `subProfiles[sub]` yet → no SUB MEMORY block injected → generate runs normally → episodic event written → first distillation triggers after 10 events. |
| No Gemini key + low primary-LLM quota | Distillation is skipped silently; profile stays as-is; generate keeps working. |
| Distillation returns malformed JSON | Parse failure logged in `lastDistillationError`; one retry; then give up for this cycle. Profile untouched. |
| Distillation contradicts a pinned user edit | Pinned items always win — merge step preserves them verbatim. |
| User clears `history` from the UI | Episodic + sub profiles preserved by default. A separate "Reset all memory" button exists for the destructive case. |
| Storage quota approaching cap | Eviction order: oldest episodic events first; oldest thread memories second; sub profiles never auto-evicted. |
| Same thread opened from two devices (no sync) | Per-device memory only; this is a known limitation, not a bug. |
| User edits a profile then triggers distillation | The pinned-item rule above protects the edits. Non-pinned items can be refined. |
| Free user hitting daily generation cap (existing) | Distillation does NOT count against the daily cap (it's a separate LLM call to Gemini Flash, not the primary generation counter). |
| Subreddit gets renamed / deprecated on Reddit | The cached profile becomes orphaned; takes up tiny space; old-data purge handles it after retainEpisodicDays. |

## Privacy

All memory is local to the user's browser. No data leaves the
extension except as part of the user's own LLM API calls (which the
user already authorizes). The distillation prompt is sent to the
user's own configured Gemini or primary LLM endpoint — no third
party.

If the user uninstalls the extension, all memory is wiped by Chrome
(standard `chrome.storage.local` behavior).

## Implementation phases

Four sequential PRs, each independently shippable.

### Phase 1 — Episodic + thread storage (no LLM yet)

Files: `background.js`, `popup.js`, content script integration.

- Add storage helpers: `appendEpisodic`, `evictEpisodic`,
  `getThreadMemory`, `setThreadMemory`.
- In `handleGenerate`, after a successful response, write the
  episodic event.
- In content script, expose `threadId` (post `name`) when on a post
  page. Popup passes it through to `handleGenerate`.
- When user clicks "Post to Reddit" or replies inline, append to
  thread memory.
- No distillation, no retrieval injection yet — pure storage layer.

**Independent value:** powers a richer History view down the line;
data starts accumulating immediately.

### Phase 2 — Distillation + retrieval

Files: `background.js`.

- Implement `distillSubProfile(sub)` (Gemini Flash + fallback).
- Implement `maybeDistill(sub)` and the chrome.alarms daily cadence.
- Implement `mergeProfiles(prior, fresh)`.
- In `handleGenerate`, before `buildPrompt`, prepend SUB MEMORY +
  THREAD CONTINUITY blocks.

**Independent value:** generations get visibly better for repeated
subs. Token budget improves.

### Phase 3 — UI surfaces

Files: `popup.html`, `popup.css`, `popup.js`.

- Sub Memory section in History tab.
- Cards with category lists, pin/edit/delete per item.
- "Update now" per-sub button.
- "📚 Using memory from N prior posts" indicator above Generate.
- Thread continuity badge on the topic-peek.

**Independent value:** transparency + control. User can correct wrong
learnings.

### Phase 4 — Polish + power-user controls

Files: `options.html`, `options.js`, `popup.js`.

- Settings: auto-distill toggle, distillation model dropdown,
  forget-after slider, indicator toggle.
- "Reset all memory" with confirm dialog.
- Backfill user-entered upvotes into distillation prompt (existing
  `history[].upvotes` field becomes a signal).
- Optional: cross-sub user-style profile (off by default).

**Independent value:** power users get knobs. Default users see no
change.

## Testing strategy

- **Pure-function tests** for `mergeProfiles`, eviction logic,
  episodic event shaping. JS unit tests in `tests/memory.test.js`
  (or whatever convention karmafarm adopts; currently no test setup
  exists, so this might require adding vitest).
- **Distillation prompt evals**: a small fixture set of (event log,
  hot posts, prior profile) → expected JSON shape. Run manually with
  a real LLM call during Phase 2 review to validate the prompt is
  doing what we expect.
- **End-to-end smoke**: load the extension on a known sub, run 11
  generations, verify the 11th triggers distillation and that the
  next generation's prompt contains the SUB MEMORY block.

## Migration

Existing keys (`history`, `repliedComments`, `personas`, etc.) are
not touched. `episodicMemory`, `subProfiles`, `threadMemory`,
`memoryPrefs` are all new keys — no schema migration on existing
data.

One-time **backfill option** in Phase 4 settings: "Import old history
as memory" — converts existing `history` entries to thin episodic
events (lots of fields will be empty because old history doesn't have
page context, but it gives distillation something to chew on for the
first run).

## Open items (deliberately deferred)

- **Cross-sub user-style profile.** Punted to Phase 4. May not be
  needed if per-sub is already good enough.
- **Cross-device sync.** Out of scope (no backend).
- **Vector retrieval.** Out of scope (per-sub bucketing suffices).
- **Distillation prompt iteration.** The Phase-2 prompt sketch above
  is a starting point; expect 1-2 rounds of tuning after the first
  real distillation runs.
