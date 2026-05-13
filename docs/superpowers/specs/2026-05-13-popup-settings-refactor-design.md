# Popup Settings + LLM Provider Refactor

Status: design
Date: 2026-05-13

## Goal

Three entangled cleanups, executed in one combined refactor because
they share the same abstraction layer:

1. Replace the chrome options page with an in-popup Settings tab.
2. Collapse the duplicated `getSettings` / `callLLM` / `callGemini`
   callsites into a single LLM abstraction, with a saved-providers
   registry instead of a single "primary" + Gemini "sidecar".
3. Declutter the History tab to three collapsible sections.

The LLM refactor lands first because the new Settings UI is built on
top of it. History declutter is independent and can land anytime.

## Non-goals

- No new providers (Anthropic, Mistral) in this pass — but the
  abstraction must make adding them additive, not structural.
- No backend, no cross-device sync. All provider keys remain in
  `chrome.storage.local` exactly as today.
- No new generation features. Pure refactor + UI relocation.

---

## Part 1 — LLM provider unification

### Current state

- `apiKey`, `apiUrl`, `model`, `customModel`, `apiProvider`,
  `dualAiEnabled`, `geminiKey`, `geminiModel` all live as flat keys
  in `chrome.storage.local`.
- `callLLM(apiKey, model, prompt, apiUrl)` for OpenAI-compatible
  endpoints.
- `callGemini(geminiKey, geminiModel, prompt)` for Google.
- 8+ handlers duplicate `const { apiKey, model, apiUrl } = await getSettings();
  const raw = await callLLM(apiKey, model || DEFAULT_MODEL, prompt, apiUrl);`
- Dual AI branching duplicated between `handleGenerate` and
  `distillSubProfile`.
- Provider preset URLs hardcoded in `options.js`, unreachable from
  `background.js`.

### New shape

#### Single provider registry

```js
// background.js — single source of truth
const PROVIDERS = {
  groq:       { name: "Groq",       shape: "openai", url: "https://api.groq.com/openai/v1/chat/completions",       defaultModel: "llama-3.3-70b-versatile" },
  openai:     { name: "OpenAI",     shape: "openai", url: "https://api.openai.com/v1/chat/completions",            defaultModel: "gpt-4o-mini" },
  together:   { name: "Together",   shape: "openai", url: "https://api.together.xyz/v1/chat/completions",          defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo" },
  openrouter: { name: "OpenRouter", shape: "openai", url: "https://openrouter.ai/api/v1/chat/completions",         defaultModel: "anthropic/claude-3.5-sonnet" },
  ollama:     { name: "Ollama",     shape: "openai", url: "http://localhost:11434/v1/chat/completions",            defaultModel: "llama3.2", localOnly: true },
  lmstudio:   { name: "LM Studio",  shape: "openai", url: "http://localhost:1234/v1/chat/completions",             defaultModel: "", localOnly: true },
  gemini:     { name: "Gemini",     shape: "gemini", url: "https://generativelanguage.googleapis.com/v1beta",      defaultModel: "gemini-2.0-flash" },
  custom:     { name: "Custom",     shape: "openai", url: "",                                                      defaultModel: "" },
};
```

#### Storage shape

One new key replaces the legacy flat keys:

```ts
type SavedProviders = {
  active: string;                              // e.g. "groq" — id of active provider
  providers: {
    [providerId: string]: {
      key: string;
      model: string;                           // user-chosen, defaults to PROVIDERS[id].defaultModel
      url?: string;                            // only for "custom"
      addedAt: number;
    }
  }
};
chrome.storage.local["aiProviders"]: SavedProviders;
```

Memory prefs continue to keep `distillationModel: "gemini-flash" | "active"`
(renamed from `"primary"` for clarity).

#### Single call interface

```js
// background.js
async function llmCall(prompt, { task = "generate" } = {}) {
  const cfg = await pickProviderForTask(task);
  // cfg => { providerId, key, model, url, shape }
  if (!cfg) throw new Error("No provider configured.");
  const raw = cfg.shape === "gemini"
    ? await callGemini(cfg.key, cfg.model, prompt, cfg.url)
    : await callOpenAILike(cfg.key, cfg.model, prompt, cfg.url);
  return raw;
}
```

`pickProviderForTask(task)`:
- `"generate"` → active provider
- `"strategy"` (Dual AI analyst pass) → saved Gemini if present, else
  active
- `"distill"` → memory pref `distillationModel`: `"gemini-flash"` →
  saved Gemini if present, else active. `"active"` → active.

Every call site collapses to:
```js
const raw = await llmCall(prompt);                       // generate
const raw = await llmCall(prompt, { task: "distill" });  // distillation
const raw = await llmCall(prompt, { task: "strategy" }); // dual-AI analyst
```

#### Settings cache

Read once at SW boot into a module-level `_providersCache`. Invalidate
on `chrome.storage.onChanged` for the `aiProviders` key. Removes ~8
redundant `chrome.storage.local.get` calls per generate.

### Migration (one-time, automatic)

On SW startup, if `aiProviders` is missing and any legacy key exists:

```
read: apiKey, apiProvider, model, apiUrl, customModel, geminiKey, geminiModel
write: aiProviders = {
  active: <apiProvider or "groq">,
  providers: {
    [apiProvider]: { key: apiKey, model: model||customModel, url: apiProvider==="custom" ? apiUrl : undefined, addedAt: Date.now() },
    ...(geminiKey ? { gemini: { key: geminiKey, model: geminiModel||"gemini-2.0-flash", addedAt: Date.now() } } : {})
  }
}
also: memoryPrefs.distillationModel "primary" → "active" (rename only)
delete: apiKey, apiProvider, model, apiUrl, customModel, dualAiEnabled, geminiKey, geminiModel
```

`dualAiEnabled` flag is dropped. If user has Gemini saved, the
strategy task automatically uses it; otherwise it falls back to the
active provider. No toggle needed.

### Public message handlers

Replace the implicit "settings live in `chrome.storage.local`" pattern
with explicit handlers:

```
aiGetProviders     → { active, providers }
aiSaveProvider     ({ id, key, model, url? }) → { ok }
aiRemoveProvider   ({ id }) → { ok }
aiSetActive        ({ id }) → { ok }
aiTestProvider     ({ id }) → { ok, latencyMs, error? }   // optional ping
```

Popup uses these instead of reading storage directly.

---

## Part 2 — In-popup Settings tab

### Tab structure

`Generate | Plan | History | Settings`

The current `More` tab (Personas) folds into Settings. `options.html`
stays one version as a legacy redirect ("Settings moved into the
extension — open the popup."), then is removed.

### Settings tab layout

Top-to-bottom, single column, scrollable:

```
┌─ Active AI ─────────────────────────────────────────┐
│  Groq · llama-3.3-70b-versatile · Connected         │
│  [Change model] [Disconnect]                        │
└─────────────────────────────────────────────────────┘

┌─ Saved providers ───────────────────────────────────┐
│  • Groq       llama-3.3-70b-versatile      [✕]     │
│  • OpenAI     gpt-4o-mini                   [✕]     │
│  • Gemini     gemini-2.0-flash              [✕]     │
│  [+ Add provider]                                    │
└─────────────────────────────────────────────────────┘

┌─ Memory ────────────────────────────────────────────┐
│  ☑ Auto-update memory                                │
│  Distillation model: [Gemini Flash ▾]                │
│  Forget after: [90 days ▾]                           │
│  ☑ Show memory indicator above Generate              │
│  [Import history as memory] [Reset all memory]       │
└─────────────────────────────────────────────────────┘

┌─ Project (for Promote mode) ────────────────────────┐
│  Name: [.....]  URL: [.....]                         │
│  Pitch: [.................]                          │
│  Always do / Never do                                │
│  [Save]                                              │
└─────────────────────────────────────────────────────┘

┌─ Personas ──────────────────────────────────────────┐
│  • TechBro Mike  [edit] [✕]                          │
│  [+ New persona]                                     │
└─────────────────────────────────────────────────────┘

┌─ Premium ───────────────────────────────────────────┐
│  FREE PLAN · 15 generations/day                      │
│  License key: [..............] [Activate]            │
└─────────────────────────────────────────────────────┘
```

### Add-provider flow

Clicking `+ Add provider` reveals an inline form:

```
Provider: [Groq ▾]
API key:  [____________________]   [Get one ↗]
Model:    [llama-3.3-70b-versatile ▾]  (auto-fills default)
[Cancel]  [Save]
```

For `custom`: an extra `URL` field appears.
For `ollama`/`lmstudio`: API key field shows "(optional, leave blank
for local)".

Saving stores into `aiProviders.providers[id]` and, if there's no
active yet, sets `active: id`.

### Active AI card behavior

- Empty state (no providers): "No AI configured. Add one to start
  generating." with a `+ Add provider` button.
- "Change model" inline-edits the model dropdown for the active
  provider.
- "Disconnect" removes the active provider entirely (after confirm).
  If others remain, prompt which becomes the new active.

### Multi-provider switching

If the user has multiple saved providers, the Saved providers list
shows a radio-style indicator. Clicking a non-active row sets it as
active. No quick-switch dropdown in the Generate tab — keeps Generate
focused on writing.

### State capture

`snapshotState` continues to round-trip the active tab so reopening
the popup lands the user back in Settings if they were mid-edit.

---

## Part 3 — History declutter

Three collapsible sections, only one open by default (Stats):

```
▾ Stats (47 total · top: r/buildinpublic 12)
   ↓ on click: shows 4-tile + sub chips inline
▸ Sub Memory (5 profiles)
▸ Recent (47 generations)
```

Per-section collapse state persists in `chrome.storage.session`.

- `Stats` collapsed view = one-line strip; expanded view = current
  4-tile row + chips.
- `Sub Memory` unchanged internally (per-card collapse already
  exists).
- `Recent` contains the search box, filter pills, and list. Collapsed
  by default (memory cards are usually the more useful surface), but
  always reachable in one click. The user's expand/collapse choice
  sticks for the session.

`Saved Templates` moves into Settings as its own card. `Performance`
section becomes opt-in via a Settings toggle (default off — most users
don't use it).

---

## Build order

```
[1] LLM abstraction
    ├─ Add PROVIDERS registry, llmCall, pickProviderForTask
    ├─ Add aiProviders storage shape + migration
    ├─ Replace all callLLM/callGemini callsites
    ├─ Wire aiGet/Save/Remove/SetActive handlers
    └─ Settings cache + onChanged invalidation

[2] In-popup Settings tab
    ├─ Add Settings tab to popup.html
    ├─ Active AI card + Saved providers list
    ├─ + Add provider inline form
    ├─ Move Memory / Project / Personas / Premium sections
    └─ options.html becomes redirect stub

[3] History declutter
    ├─ Three collapsibles in popup.html
    ├─ Persistence in chrome.storage.session
    ├─ Templates → Settings card
    └─ Performance → opt-in toggle

[4] Cleanup
    ├─ Remove options.html + options.js + options.css
    └─ Drop legacy storage keys after one release
```

Each step ships independently. Step 1 is invisible to users (pure
refactor). Step 2 is the user-visible "settings moved" change. Step 3
is the user-visible decluttering.

## Migration safety

- The storage migration runs once on SW startup. It's idempotent: if
  `aiProviders` already exists, nothing is touched.
- Legacy keys are read and then deleted in a single transaction so a
  half-finished migration doesn't leave a split-brain config.
- If migration fails, legacy keys stay; the new abstraction reads them
  as a fallback for one release.

## Testing

- Unit: `pickProviderForTask` resolution table (active / strategy /
  distill) under combos of (gemini saved, gemini not saved,
  distillModel pref).
- Unit: migration from legacy keys → new shape.
- Smoke: add 3 providers, switch active, generate, distill, confirm
  hot posts still fetch, confirm settings cache invalidates on
  changes.

## Open items (deferred)

- Per-task model override (e.g. "always use OpenAI for titles") —
  out of scope; would need a per-task config map.
- Bulk import/export of providers (one-click clone to another
  device) — out of scope; no backend.
- Provider-specific generation params (temperature, max tokens) —
  current code uses fixed defaults inside `callLLM`/`callGemini`; not
  surfaced in Settings.

## Risks

- Migration runs in SW startup — if it throws on a user's stored
  data, generation breaks. Mitigation: wrap in try/catch, fall back
  to legacy keys, surface error in console (not UI).
- `chrome.storage.onChanged` invalidation needs to be installed
  before the first read, or a stale cache could outlive a save.
  Mitigation: install listener at top of background.js, before any
  cache reads happen.
- options.html as a "redirect" needs to handle the case where the
  user opens it directly (post-removal Chrome shows a 404 — we should
  leave the file in place with a redirect message for one release).
