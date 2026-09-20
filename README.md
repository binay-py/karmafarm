# KarmaFarm — Reddit Copilot

A Chrome extension that drafts Reddit comments and posts in **your** voice, using **your** AI API key.

Instead of prompting a model to "write casually," KarmaFarm learns voice by imitation: you give it three real upvoted comments, and it matches their sentence shape, slang, casing, and length. It reads the live thread you're looking at, studies the subreddit you're posting to, and drafts something that reads like a person wrote it.

<p align="center">
  <img src="docs/karmafarm-voice.gif" alt="Three of your own upvoted comments feed into the prompt alongside the live thread and the subreddit profile; three drafts come out matching your voice." width="100%">
</p>

> **Requires a paid Webmatrices account.** The extension hard-gates on your license at popup open — there is no free tier. See [Requirements](#requirements).

---

## How it works

```
┌─────────────┐   sendMessage    ┌──────────────────┐   fetch    ┌──────────────┐
│   popup/    │ ───────────────► │  background.js   │ ─────────► │  LLM API     │
│  (all UI)   │ ◄─────────────── │ (service worker) │            │  Reddit JSON │
└─────────────┘    response      │   + modules/     │            │  webmatrices │
       │                         └──────────────────┘            └──────────────┘
       │ chrome.scripting                   │
       ▼                                    ▼
┌────────────────────────────────────────────────────┐
│  content.js / dom-inject.js                        │
│  injected into the live Reddit tab, on demand      │
└────────────────────────────────────────────────────┘
```

Three isolated contexts. The popup owns the UI and nothing else. The service worker owns all network, LLM, and persistence. Content scripts are injected only when a Reddit page needs to be read or filled — never declared in the manifest.

Both the popup and the service worker can be killed by Chrome at any moment. Most of the non-obvious code in this repo exists to survive that (see [`modules/op-lifecycle.js`](#long-running-operations)).

---

## Requirements

| | |
|---|---|
| **Browser** | Chrome / Chromium with Manifest V3 support |
| **License** | Paid Webmatrices account — [webmatrices.com/karmafarm](https://webmatrices.com/karmafarm) |
| **AI key** | One provider key of your own (Groq's free tier is enough to start) |
| **Node** | Only for building — `npm install` then `npm run build:prod` |

Licensing is checked live against `webmatrices.com` on every popup open, using your browser cookie. Nothing is cached, so upgrades and sign-outs take effect immediately.

---

## Install

### From source

```bash
git clone https://github.com/binay-py/karmafarm.git
```

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. **Load unpacked** → select the `karmafarm` folder
4. Click the extension icon

### Built package

```bash
npm install
npm run build:prod        # → dist/ + a zip in ~/Downloads
npm run build:prod:dir    # → dist/ only, load-unpacked friendly
```

---

## Setup

**1 · Sign in.** Open the popup. If you're not signed in to webmatrices.com, it will send you to the login page.

**2 · Add an AI provider.** Settings → paste a key. Groq is the recommended start — generous free tier, fast.

| Provider | Free tier | Default model |
|---|---|---|
| **Groq** | Yes, generous | `llama-3.3-70b-versatile` |
| **OpenRouter** | Yes, limited | `openai/gpt-oss-20b:free` |
| **Together** | Yes, limited | `Llama-3.3-70B-Instruct-Turbo` |
| **OpenAI** | No | `gpt-4o-mini` |
| **Gemini** | Yes | `gemini-2.0-flash` |
| **Ollama** | Local | `llama3.2` |
| **LM Studio** | Local | — |
| **Custom** | — | Any OpenAI-compatible endpoint |

Keys live in `chrome.storage.local` and are sent only to the provider you configured.

**3 · Create a persona.** A persona is a name, a subreddit, and **three real upvoted comments**. That's the whole thing — no tone sliders, no description fields. The samples carry the voice.

Pick comments that actually sound like you. Three good ones beat thirty mediocre ones.

---

## Core concepts

### Personas

```js
{ name: "casual dev", sub: "webdev", samples: [ "...", "...", "..." ] }
```

The samples go into the prompt verbatim under `VOICE SAMPLES`, and the model imitates them. This is deliberate — instructing a model to "be casual" produces an LLM's idea of casual, while showing it three real comments produces something closer to the real thing.

You can hand-write personas or let KarmaFarm suggest them from subreddits you've already been studied.

### Intents

Every generation carries one intent, which shapes what the draft is *for*:

| Intent | What it does |
|---|---|
| `react` | Authentic reaction. No agenda. **Default.** |
| `ask` | A real question that pushes the discussion forward |
| `promote` | Works your project in naturally — requires a configured Project |

For `promote`, pick a pitch style: `subtle`, `story`, `direct`, or `question`. It shapes *how* the mention lands, not whether it happens.

### Modes

| Mode | Output |
|---|---|
| `comment` | 3 drafts replying to the **post** |
| `reply` | 3 drafts replying to a **specific comment**, with its parent chain |
| `post` | One post body |
| `fullpost` | `TITLE` + `FLAIR` + `BODY`, ready for the submit page |

### Subreddit memory

KarmaFarm learns what works on a subreddit **from the subreddit itself** — not from your past output. Learning from your own generations is a feedback loop that drifts; learning from real community scores stays anchored.

When you visit `reddit.com/r/<sub>` and that sub's profile is missing or more than 24 hours old, a study runs quietly in the background:

1. Fetch 10 hot posts
2. Fetch each full thread
3. Sample comments by score — **high, middle, and low** (the low scorers teach what fails)
4. Compress to fit the token budget
5. One LLM call → a JSON profile of what works, baseline voice, and taboos
6. Merge with the existing profile

The resulting profile feeds `post` and `fullpost` generations, where persona samples alone aren't enough — samples are comments, and they teach voice but not post structure.

Manage or wipe profiles in Settings → Memory.

### Projects

For `promote` intent. A project is a name, a pitch, and a URL. The pitch gets rendered into the prompt so the model has something concrete to mention rather than a vague anchor phrase.

---

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl` + `Enter` | Generate, from anywhere |
| `Ctrl` + `G` | Generate |
| `Ctrl` + `R` | Re-read the current Reddit page |
| `Ctrl` + `Shift` + `C` | Copy first result |
| `1` / `2` / `3` | Copy result 1, 2, or 3 (when not typing) |
| `Enter` | Generate, from the subreddit or topic field |
| `Esc` | Close the popup |

---

## Project structure

```
karmafarm/
├── manifest.json               Chrome MV3 manifest
├── background.js               Service worker — message router, auth, submit flow
├── content.js                  Reddit DOM scraper + submit-click watcher
├── build.js                    Dev/prod build + zip
├── webmatrices.config.json     Tool slug, price, display name
│
├── modules/
│   ├── ai.js                   Provider registry, transports, llmCall()
│   ├── generate.js             Prompt assembly, generation, result parsing
│   ├── memory.js               Sub profiles, thread memory, profile merging
│   ├── sub-study.js            Subreddit study pipeline
│   ├── sub-tracker.js          Ambient trigger — watches tabs for /r/<sub>
│   ├── thread-compress.js      Layered thread compression
│   ├── reddit-api.js           Reddit JSON client, retries, old.reddit fallback
│   ├── reddit.js               Hot posts, rules, promo detection
│   ├── dom-inject.js           Fills Reddit's composer (old + shreddit)
│   ├── op-lifecycle.js         Durable state for long operations
│   ├── persona-store.js        Persona CRUD
│   ├── wm-auth.js              Webmatrices entitlements client
│   ├── wm-env.js               Environment + request headers
│   └── wm-download.js          Download client
│
├── popup/
│   ├── popup.html              Popup markup
│   ├── popup.js                Popup logic
│   └── popup.css               Styles, CSS-variable theming
│
├── assets/icons/               16 / 48 / 128 px icons
├── docs/superpowers/specs/     Design specs
├── report/                     Implementation notes
└── mistakes/                   Post-mortems
```

---

## Architecture notes

### Message routing

`background.js` exposes a flat handler table rather than a switch:

```js
const MESSAGE_HANDLERS = {
  generate: handleGenerateWithLifecycle,
  memoryDistillSub: handleMemoryStudySubWithLifecycle,
  aiSaveProvider: handleAiSaveProvider,
  // …
};
```

Those keys are the extension's internal API. Adding a capability means adding an entry.

### Provider abstraction

`modules/ai.js` normalizes eight providers to two wire formats via a `shape` field (`"openai"` or `"gemini"`). Adding a provider is one entry in `PROVIDERS` — no call-site changes.

`ai.js` deliberately imports nothing from `memory.js`; callers pass task preferences in. It stays a leaf node.

### Long-running operations

Generation takes 5–15 seconds. Users click away, and the popup dies. So long operations don't return results to the popup — they write a record to storage:

```js
{ status: "running" | "done" | "error", startedAt, completedAt, params, viewedAt, ...payload }
```

`withLifecycle()` wraps any handler in that state machine. When the popup reopens it reads the record and renders whatever finished while it was closed.

- **Singleton records** (`kf_lastGen`) — last result wins
- **Keyed records** (`kf_lastStudy`, keyed by sub) — many subs study concurrently without clobbering
- **`viewedAt`** distinguishes "done, already seen" from "done, new since last open"
- **Orphan locks self-heal** after `STALE_RUNNING_MS` (2 min), so a worker killed mid-flight leaves a stale record, not a deadlock

A `chrome.runtime.onConnect` port named `kf_popup` tracks whether the popup is open. Operations that finish with it closed fire a desktop notification; with it open, the UI just updates.

### Thread compression

Threads are compressed to fit ~8,000 chars, cheapest layer first, escalating only as needed:

| Layer | Method | Loss |
|---|---|---|
| L1 | Strip markdown, collapse whitespace | None |
| L2 | Truncate siblings to 200 chars, drop `depth ≥ 2 && score < 1` | By relevance |
| L3 | Chrome's on-device `ai.summarizer` | Lossy, free |
| L4 | Hard truncate | Last resort |

**The post body is never compressed** — that's the thing being replied to, and it stays at full fidelity.

### Reading vs. writing Reddit

**Reads** go over HTTP JSON with `credentials: "include"` (anonymous requests from extension contexts now 403), retrying with backoff and falling back to `old.reddit.com` on 403/429.

**Writes** go through DOM injection, because there's no usable write API from an extension. `dom-inject.js` drives the real composer and supports both old Reddit and shreddit — the latter needs shadow-DOM piercing and multiple selector fallbacks per element, since shreddit mounts and unmounts its UI constantly.

A delegated capture-phase click listener in `content.js` detects when you press Reddit's own Reply/Post button within 30s of a KarmaFarm fill, which closes the loop on what was actually submitted.

---

## Building

```bash
npm run build:dev        # BASE_URL → localhost:5173
npm run build:dev:lvh    # BASE_URL → webmatrices.lvh.me, outputs dist-dev/
npm run build:prod       # prod, zipped to ~/Downloads
npm run build:prod:dir   # prod, unzipped
npm run build:store      # prod + strips manifest.key for Web Store upload
```

Prod builds strip `localhost` host permissions from the manifest.

---

## Tech stack

Manifest V3 · vanilla HTML/CSS/JS, no frameworks · ES modules in the service worker · `chrome.storage.local` and `.session` · Chrome Scripting, Alarms, and Notifications APIs · `archiver` as the only dependency, build-time only

---

## License

Copyright © Binay Bhandari. All rights reserved.

This source is published for transparency and is not licensed for redistribution or commercial reuse. KarmaFarm is a paid product — see [webmatrices.com/karmafarm](https://webmatrices.com/karmafarm).
