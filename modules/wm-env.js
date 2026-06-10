// =============================================================================
// WMEnv — KarmaFarm-scoped webmatrices environment.
//
// This is the ESM-wrapped equivalent of webmatrices-extension-core/utils/env.js.
// The other three webmatrices tools (twitter_to_llm_txt, reddit_to_llm_text,
// fiverr-seo-analyzer) use a classic-SW build that substitutes __WM_*__ tokens
// at copy time. KarmaFarm's background is an ES module, so we just inline the
// KarmaFarm values directly. Source values come from ./webmatrices.config.json.
//
// Also re-attaches WMEnv to globalThis/self/window so any future code copied
// verbatim from the core (which reads `globalThis.WMEnv`) keeps working.
// =============================================================================

const ENV = "prod";  // flip to "dev" + change BASE_URL when testing against localhost:5173
const BASE_URL = "https://webmatrices.com";
const TOOL_SLUG = "karmafarm";
const TOOL_PATH = "/karmafarm";

function url(path) {
  if (path == null || path === "") return BASE_URL;
  const s = String(path);
  if (/^https?:\/\//i.test(s)) return s;
  return s.startsWith("/") ? BASE_URL + s : BASE_URL + "/" + s;
}

const EXTENSION_ID_HEADER = "X-WM-Extension-Id";

function extensionId() {
  return (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) || "";
}

/** Build the headers every server fetch needs: the extension id (so the
 *  server has a fallback when MV3 strips the chrome-extension origin from
 *  background-SW fetches) plus whatever the caller passes in. */
function fetchHeaders(extra) {
  const id = extensionId();
  const out = extra ? { ...extra } : {};
  if (id) out[EXTENSION_ID_HEADER] = id;
  return out;
}

export const WMEnv = {
  ENV,
  BASE_URL,
  TOOL_SLUG,
  TOOL_PATH,
  isDev: ENV === "dev",
  isProd: ENV === "prod",
  url,
  EXTENSION_ID_HEADER,
  extensionId,
  fetchHeaders,
  urls: {
    home: BASE_URL,
    toolHome: url(TOOL_PATH),
    help: url(TOOL_PATH),
    history: url(TOOL_PATH + "/history"),
    dashboard: url(TOOL_PATH + "/history"),
    login: url("/login?next=" + TOOL_PATH),
    // #unlock targets the PaywallGate card on /karmafarm so the browser
    // scrolls the upgrade CTA into view instead of dropping the user
    // at the top of the page.
    checkout: url(TOOL_PATH + "#unlock"),
  },
};

// Back-compat: attach to globals so any verbatim-copied core code that reads
// `globalThis.WMEnv` continues to work without modification.
if (typeof globalThis !== "undefined") globalThis.WMEnv = WMEnv;
if (typeof self !== "undefined") self.WMEnv = WMEnv;
if (typeof window !== "undefined") window.WMEnv = WMEnv;
