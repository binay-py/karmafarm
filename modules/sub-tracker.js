// ===== Sub-tracker =====
// Background-side: listens for tab activity on Reddit pages, detects when
// the user is on /r/<sub>/, and fires the sub-study pipeline if the
// distilled profile for that sub is stale (>24h) or missing.
//
// Each sub gets at most one study pipeline running at a time (single-
// flight gate via `studyingAt` timestamp in storage). Crashed/abandoned
// studies are treated as expired after 5 min so the system can recover.
//
// This module exports installSubTracker() to be called once from
// background.js boot — it wires the chrome.tabs listeners and the idle
// check. The actual study pipeline lives in modules/sub-study.js.

import { studySub } from "./sub-study.js";

export const SUB_STALE_MS = 24 * 60 * 60 * 1000;       // 24 hours
export const STUDY_LOCK_MS = 5 * 60 * 1000;             // 5 min single-flight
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
 *  stale. Also checks the single-flight lock so concurrent visits don't
 *  fire duplicate studies. */
export async function shouldStudy(sub) {
  try {
    const { subProfiles = {} } = await chrome.storage.local.get("subProfiles");
    const p = subProfiles[sub];
    if (!p) return true;
    const now = Date.now();
    // Honor an active study lock — don't start another one.
    if (p.studyingAt && (now - p.studyingAt) < STUDY_LOCK_MS) return false;
    if (!p.lastStudiedAt) return true;
    return (now - p.lastStudiedAt) > SUB_STALE_MS;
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
