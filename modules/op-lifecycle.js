// ===== Op lifecycle =====
//
// Single source of truth for the "long operation that outlives a popup"
// pattern. Used by Generate, Post Ideas, Update Memory, Quick Persona
// Generate. Shared by background (writes records) and popup (reads them).
//
// Two flavours of op:
//
//   SINGLETON — one record per op type. Last result wins.
//     storage shape: { [storageKey]: <record> }
//     descriptor uses: storageKey
//     used by: kf_lastGen, kf_lastPostIdeas, kf_lastPersonas
//
//   KEYED — many records per op type, keyed by a resource id (e.g. sub).
//     storage shape: { [storageKey]: { [key]: <record>, … } }
//     descriptor uses: storageKey + keyFrom(msg)
//     used by: kf_lastStudy (keyed by sub — many subs can have their
//              own in-flight study state without overwriting each other)
//
// Record shape (same in both flavours):
//
//   {
//     status:      "running" | "done" | "error",
//     startedAt:   number,
//     completedAt: number,            // only on done/error
//     params:      { … },             // small ID-ish object set by caller
//     viewedAt:    number,            // 0 until popup renders the result
//     error?:      string,            // only on error
//     ...payload                      // op-specific keys: results, ideas, …
//   }
//
// "viewedAt" lets the popup decide whether a done record is new since
// the last open — once rendered, it's marked viewed and won't re-render.

const VIEW_WINDOW_MS = 30 * 60 * 1000;
export const STALE_RUNNING_MS = 2 * 60 * 1000;

function store() {
  return chrome.storage.session || chrome.storage.local;
}

// ===== Low-level storage primitives =====
//
// All higher-level functions read/write through these. They handle both
// singleton ("singleton storageKey holds the record directly") and keyed
// ("storageKey holds a bucket of records by key") shapes.

async function readRaw(storageKey, key) {
  try {
    const got = await store().get(storageKey);
    const slot = got?.[storageKey];
    if (key == null) {
      // Singleton: slot IS the record.
      return slot || null;
    }
    // Keyed: slot is a { [key]: record } bucket.
    return (slot && typeof slot === "object" && slot[key]) || null;
  } catch (_) { return null; }
}

async function writeRaw(storageKey, key, value) {
  try {
    if (key == null) {
      // Singleton: store / clear the record directly.
      if (value == null) await store().remove(storageKey);
      else await store().set({ [storageKey]: value });
      return;
    }
    // Keyed: merge into the existing bucket so concurrent ops don't
    // clobber each other's records.
    const got = await store().get(storageKey);
    const bucket = (got?.[storageKey] && typeof got[storageKey] === "object")
      ? { ...got[storageKey] } : {};
    if (value == null) delete bucket[key];
    else bucket[key] = value;
    await store().set({ [storageKey]: bucket });
  } catch (_) { /* */ }
}

// ===== Record CRUD =====

export async function recordRunning(storageKey, params = {}, key = null) {
  await writeRaw(storageKey, key, {
    status: "running",
    startedAt: Date.now(),
    params,
    viewedAt: 0,
  });
}

export async function recordDone(storageKey, { startedAt, params, payload = {} }, key = null) {
  await writeRaw(storageKey, key, {
    status: "done",
    startedAt,
    completedAt: Date.now(),
    params,
    viewedAt: 0,
    ...payload,
  });
}

export async function recordError(storageKey, { startedAt, params, error }, key = null) {
  await writeRaw(storageKey, key, {
    status: "error",
    startedAt,
    completedAt: Date.now(),
    params,
    error: String(error || "Failed"),
    viewedAt: 0,
  });
}

export async function markViewed(storageKey, key = null) {
  const rec = await readRaw(storageKey, key);
  if (!rec) return;
  await writeRaw(storageKey, key, { ...rec, viewedAt: Date.now() });
}

export async function clearRecord(storageKey, key = null) {
  await writeRaw(storageKey, key, null);
}

// ===== Classification =====

/** Inspect a lifecycle record and return how the popup should treat it.
 *  Returns null when there's nothing to do (no record / already viewed /
 *  too old to surface). Otherwise one of:
 *    { kind: "stale-running", rec } — running > STALE_RUNNING_MS ago (abandoned)
 *    { kind: "running", rec }
 *    { kind: "done",    rec }
 *    { kind: "error",   rec }
 */
function classify(rec) {
  if (!rec) return null;
  const completedAt = rec.completedAt || rec.startedAt || 0;
  const ageMs = Date.now() - completedAt;
  if (ageMs > VIEW_WINDOW_MS) return null;
  if (rec.viewedAt && rec.viewedAt >= (rec.completedAt || 0)) return null;
  if (rec.status === "running") {
    return (Date.now() - (rec.startedAt || 0)) > STALE_RUNNING_MS
      ? { kind: "stale-running", rec }
      : { kind: "running", rec };
  }
  if (rec.status === "done" || rec.status === "error") {
    return { kind: rec.status, rec };
  }
  return null;
}

/** Read + classify in one call. Singleton or keyed via `key`. */
export async function readPending(storageKey, key = null) {
  const rec = await readRaw(storageKey, key);
  return classify(rec);
}

/** Lightweight "is anything actively running for this op/key right now?"
 *  check — used by callers that just need a yes/no (e.g. sub-tracker
 *  deciding whether to skip an auto-trigger). Returns true only when the
 *  record exists, has status:"running", AND isn't stale. */
export async function isRunning(storageKey, key = null) {
  const rec = await readRaw(storageKey, key);
  if (!rec || rec.status !== "running") return false;
  return (Date.now() - (rec.startedAt || 0)) <= STALE_RUNNING_MS;
}

// ===== Background-side: withLifecycle wrapper =====

/** Wrap a message handler so it records lifecycle state around the
 *  original call and (optionally) fires a notification on completion.
 *
 *  Descriptor:
 *    storageKey         — record location
 *    keyFrom(msg)       — if present, treat as a KEYED op; the bucket
 *                         under storageKey holds one record per key
 *    paramsFrom(msg)    — pull a small params object to persist
 *    payloadFrom(res)   — extract op-specific success payload (results,
 *                         ideas, personas, …) — spread onto done record
 *    isError(res)       — override the default error detector
 *    notifyDone(res,p)  → { title, message } | null
 *    notifyError(res,p) → { title, message } | null
 *
 *  notify(...)          — third arg: the dispatcher's notification
 *                         helper (background owns chrome.notifications).
 */
export function withLifecycle(handler, opts, notify) {
  const {
    storageKey,
    keyFrom,
    paramsFrom = () => ({}),
    payloadFrom = () => ({}),
    isError = (r) => !!(r?.error || r?.ok === false),
    notifyDone,
    notifyError,
  } = opts;

  return async (msg) => {
    const startedAt = Date.now();
    const params = paramsFrom(msg) || {};
    const recordKey = keyFrom ? keyFrom(msg) : null;
    await recordRunning(storageKey, params, recordKey);

    let response;
    try {
      response = await handler(msg);
    } catch (e) {
      response = { error: String(e?.message || e) };
    }

    const errored = isError(response);
    if (errored) {
      await recordError(storageKey,
        { startedAt, params, error: response?.error || "Failed" },
        recordKey);
      if (notify && notifyError) {
        const n = notifyError(response, params);
        if (n) notify({ id: storageKey + "_" + (recordKey || "") + "_" + startedAt, ...n });
      }
    } else {
      await recordDone(storageKey,
        { startedAt, params, payload: payloadFrom(response) },
        recordKey);
      if (notify && notifyDone) {
        const n = notifyDone(response, params);
        if (n) notify({ id: storageKey + "_" + (recordKey || "") + "_" + startedAt, ...n });
      }
    }
    return response;
  };
}

// ===== Popup-side: consumeIfFresh =====

/** Read the record, fire the matching handler, mark done/error records
 *  viewed, and clear stale-running records.
 *
 *  Singleton call:  consumeIfFresh(storageKey, handlers)
 *  Keyed call:      consumeIfFresh(storageKey, handlers, key)
 *
 *  Handlers shape:  { onRunning, onStaleRunning, onDone, onError }
 *  Each handler is called as (rec) and is optional.
 */
export async function consumeIfFresh(storageKey, handlers = {}, key = null) {
  const r = await readPending(storageKey, key);
  if (!r) return;
  if (r.kind === "stale-running") {
    await clearRecord(storageKey, key);
    handlers.onStaleRunning?.(r.rec);
    return;
  }
  if (r.kind === "running") {
    handlers.onRunning?.(r.rec);
    return;
  }
  if (r.kind === "done") {
    await markViewed(storageKey, key);
    handlers.onDone?.(r.rec);
    return;
  }
  if (r.kind === "error") {
    await markViewed(storageKey, key);
    handlers.onError?.(r.rec);
    return;
  }
}

/** Sweep ALL keys under a keyed storageKey, clearing any stale-running
 *  records. Useful on popup open: covers the case where Chrome closed
 *  mid-study so multiple subs may have orphan locks. */
export async function clearAllStaleKeyed(storageKey) {
  try {
    const got = await store().get(storageKey);
    const bucket = got?.[storageKey];
    if (!bucket || typeof bucket !== "object") return;
    let mutated = false;
    const next = {};
    for (const [k, rec] of Object.entries(bucket)) {
      if (rec?.status === "running" && (Date.now() - (rec.startedAt || 0)) > STALE_RUNNING_MS) {
        mutated = true;
        // drop it
      } else {
        next[k] = rec;
      }
    }
    if (mutated) await store().set({ [storageKey]: next });
  } catch (_) { /* */ }
}

// ===== Storage keys (canonical list — import from here, don't redefine) =====
export const LAST_GEN_KEY      = "kf_lastGen";       // singleton
export const LAST_IDEAS_KEY    = "kf_lastPostIdeas"; // singleton
export const LAST_PERSONAS_KEY = "kf_lastPersonas";  // singleton
export const LAST_STUDY_KEY    = "kf_lastStudy";     // KEYED by sub
