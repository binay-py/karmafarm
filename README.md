# KarmaFarm - Reddit Content Generator

A Chrome extension that generates engaging Reddit titles, posts, and comments using AI. Supports multiple LLM providers including Groq (free), OpenAI, Together, OpenRouter, Ollama, and LM Studio.

## Features

### Content Generation
- **Titles** — Generate 5 Reddit-ready post titles for any subreddit
- **Posts** — Generate full post bodies with authentic Reddit voice
- **Comments** — Generate contextual replies to any comment thread
- **Quick Reactions** — One-click Agree/Funny/Question/Disagree comment starters
- **Bulk Mode** — Generate for multiple subreddits at once (PRO)

### Reddit Integration
- **Auto-Read Page** — Scrapes post title, body, and all comments from any Reddit page
- **Comment Picker** — Select any comment to generate a contextual reply
- **Auto-Reply** — Posts replies directly on Reddit without leaving the extension
- **One-Click Post** — Open Reddit submit page with your generated title pre-filled
- **OP Detection** — Automatically detects if you're the post author and adjusts tone

### Smart Features
- **Human Score** — AI detection score rates how human your text sounds (0-100%)
- **Subreddit Rules** — Warnings for 39 subreddits with posting rules
- **Subreddit Presets** — Auto-sets mode and tone for popular subreddits
- **Dual AI** — Optional Gemini strategy analysis + primary LLM generation
- **Trending Topics** — Discover what's trending in any subreddit
- **Best Time to Post** — Shows optimal posting times with timezone conversion
- **Post Reminders** — Set Chrome notifications for best posting times
- **Cross-Post Suggestions** — AI suggests other subreddits for your content

### History & Tracking
- **History** — Searchable history with filter pills (All/Titles/Posts/Comments)
- **Performance Tracking** — Log upvotes and see avg performance by tone, subreddit, and mode
- **Templates** — Save, export, and import your best generations
- **Personas** — Create custom writing personas (PRO)

### UX
- **Onboarding** — First-run setup wizard for new users
- **Dark Mode** — Full dark theme with CSS variable system
- **Keyboard Shortcuts** — Ctrl+Enter to generate, 1/2/3 to copy results, and more
- **Character Count** — Color-coded char count for titles (green/yellow/red at 300 limit)
- **Rate Limit Feedback** — Clear error messages for API issues (429, 401, 403, etc.)

## Installation

1. Clone the repo:
   ```
   git clone https://github.com/binay-py/karmafarm.git
   ```
2. Open Chrome and go to `chrome://extensions`
3. Enable **Developer mode** (top right toggle)
4. Click **Load unpacked** and select the `karmafarm` folder
5. Click the extension icon to open the popup
6. Follow the onboarding wizard or go to Settings to add your API key

## Setup

### Get a Free API Key (Groq)
1. Go to [console.groq.com/keys](https://console.groq.com/keys)
2. Create an account and generate a free API key
3. Paste it in the extension settings

### Supported Providers
| Provider | Free Tier | API URL |
|----------|-----------|---------|
| **Groq** | Yes (generous) | `api.groq.com` |
| **OpenAI** | No | `api.openai.com` |
| **Together** | Yes (limited) | `api.together.xyz` |
| **OpenRouter** | Yes (limited) | `openrouter.ai` |
| **Ollama** | Local/Free | `localhost:11434` |
| **LM Studio** | Local/Free | `localhost:1234` |

## Project Structure

```
karmafarm/
├── manifest.json          # Chrome MV3 manifest
├── background.js          # Service worker — LLM calls, premium, reminders
├── content.js             # Reddit DOM scraper — injected on demand
├── popup/
│   ├── popup.html         # Extension popup UI
│   ├── popup.js           # Popup logic — generation, history, presets
│   └── popup.css          # Styles with CSS variables for dark mode
├── options/
│   ├── options.html       # Settings page
│   ├── options.css        # Settings styles
│   └── options.js         # Provider config, license activation
├── assets/
│   └── icons/             # Extension icons (16, 48, 128)
├── report/
│   └── implementation-report.md
└── mistakes/
    └── mistakes-report.md
```

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` | Generate from anywhere |
| `1` / `2` / `3` | Copy result #1, #2, or #3 |
| `Ctrl+G` | Generate |
| `Ctrl+R` | Read Reddit page |
| `Ctrl+Shift+C` | Copy first result |
| `Ctrl+1/2/3` | Switch mode (Titles/Post/Comment) |
| `Enter` | Generate (from subreddit/topic fields) |
| `Esc` | Close popup |

## Tech Stack

- **Chrome Extension** — Manifest V3
- **Frontend** — Vanilla HTML/CSS/JS (no frameworks)
- **AI** — OpenAI-compatible chat completions API
- **Storage** — `chrome.storage.local`
- **APIs** — Chrome Scripting, Alarms, Notifications

## License

This project is for educational purposes.
