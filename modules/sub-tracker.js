// ===== Sub-tracker =====
// Background-side: listens for tab activity on Reddit pages, detects when
// the user is on /r/<sub>/, and fires the sub-study pipeline if the
// distilled profile for that sub is stale (>24h) or missing.
//
// In-flight gating: defers to op-lifecycle (kf_lastStudy keyed by sub).
// If a study is already running for this sub, we skip the auto-trigger.
// Stale-detection lives in op-lifecycle (orphan locks auto-clear after
// STALE_RUNNING_MS), so we don't need a separate timeout here.

import { studySub } from "./sub-study.js";
import { isRunning, LAST_STUDY_KEY } from "./op-lifecycle.js";

export const SUB_STALE_MS = 24 * 60 * 60 * 1000;       // 24 hours
const URL_DEBOUNCE_MS = 2000;

const subUrlRe = /^https?:\/\/(www\.|old\.|new\.|sh\.)?reddit\.com\/r\/([^/?#]+)/i;

// In-memory debounce timers, one per sub.
const _pending = new Map();

/** Parse a Reddit URL to its subreddit name, lowercased. Returns null
 *  for non-Reddit URLs or paths without a /r/<sub>/ segment. */
export function extractSubFromUrl(url) {
  if (!url) return null;
  const m = subUrlRe.exec(url);
  if (!m) return null;
  return m[2].toLowerCase();
}

/** Should we (re-)study this sub? Returns true if profile is missing or
 *  stale. Honors the lifecycle module's in-flight check so concurrent
 *  visits don't fire duplicate studies. */
export async function shouldStudy(sub) {
  try {
    // Lifecycle module is the source of truth for "is a study running".
    if (await isRunning(LAST_STUDY_KEY, sub)) return false;
    const { subProfiles = {} } = await chrome.storage.local.get("subProfiles");
    const p = subProfiles[sub];
    if (!p) return true;
    if (!p.lastStudiedAt) return true;
    return (Date.now() - p.lastStudiedAt) > SUB_STALE_MS;
  } catch (_) {
    return false;
  }
}

/** Debounced study trigger — called whenever the user lands on or revisits
 *  a sub URL. Multiple calls within URL_DEBOUNCE_MS for the same sub
 *  collapse into one. */
function triggerStudy(sub) {
  const existing = _pending.get(sub);
  if (existing) clearTimeout(existing);
  const handle = setTimeout(async () => {
    _pending.delete(sub);
    try {
      if (await shouldStudy(sub)) {
        await studySub(sub);
      }
    } catch (e) {
      console.warn("[sub-tracker] study failed for", sub, e);
    }
  }, URL_DEBOUNCE_MS);
  _pending.set(sub, handle);
}

/** Install the chrome.tabs listeners. Idempotent — calling twice doesn't
 *  double-install (chrome.tabs.onUpdated will simply have two listeners,
 *  which is harmless given the debounce, but we guard anyway). */
let _installed = false;
export function installSubTracker() {
  if (_installed) return;
  _installed = true;

  chrome.tabs.onActivated?.addListener(async ({ tabId }) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      const sub = extractSubFromUrl(tab?.url);
      if (sub) triggerStudy(sub);
    } catch (_) { /* tab closed during query, ignore */ }
  });

  chrome.tabs.onUpdated?.addListener((_tabId, changeInfo, tab) => {
    // Only react when the URL changes — ignore title/favicon updates etc.
    if (!changeInfo.url) return;
    const sub = extractSubFromUrl(changeInfo.url);
    if (sub) triggerStudy(sub);
  });
}
