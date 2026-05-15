// =============================================================================
// Persona store — the single read/write choke point for personas in
// chrome.storage.local.
//
// A persona is now ONLY a name + subreddit + 3 verbatim sample comments. No
// description, voice block, age, quirks, interests, or styles. The samples
// are the entire style; the writing-style-as-prose fields that used to live
// here were the failure surface that produced the "I built a breast health
// tracker after losing my mom to cancer" output, so they're gone for good.
//
// Old-shape personas in storage are wiped lazily on first read. There's no
// backward-compatibility shim — the persona schema before this redesign
// produced unsafe output and is not worth carrying forward.
// =============================================================================

const PERSONAS_KEY = "personas";
const MIGRATION_DONE_KEY = "kf_personas_samples_v1_migrated";
const MIGRATION_PENDING_NOTICE_KEY = "kf_personas_migration_notice_pending";

/**
 * New persona shape. Anything missing `samples` is treated as legacy.
 *
 * `rules` is optional — short user-typed directives applied when this
 * persona generates ("do not start convo with 'Honestly'", "keep replies
 * under 50 words"). Empty / missing means no rules block in the prompt.
 */
function isNewShape(p) {
	return (
		p &&
		typeof p === "object" &&
		typeof p.name === "string" &&
		typeof p.sub === "string" &&
		Array.isArray(p.samples) &&
		p.samples.length > 0 &&
		p.samples.every((s) => typeof s === "string" && s.trim().length > 0)
	);
}

/** Normalize a rules array — strip empties, trim, cap length, dedupe. */
export function normalizeRules(rules) {
	if (!Array.isArray(rules)) return [];
	const seen = new Set();
	const out = [];
	for (const r of rules) {
		const v = String(r || "").trim().slice(0, 140);
		if (!v) continue;
		const key = v.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(v);
	}
	return out.slice(0, 12);
}

/**
 * Load personas from storage, dropping any legacy-shape entries on the way
 * out. If at least one legacy entry was found, leaves a notice flag so the
 * popup can tell the user their old personas were retired.
 *
 * Always returns an array. Never throws — storage errors degrade to empty.
 */
export async function loadPersonas() {
	try {
		const got = await chrome.storage.local.get([PERSONAS_KEY, MIGRATION_DONE_KEY]);
		const raw = Array.isArray(got[PERSONAS_KEY]) ? got[PERSONAS_KEY] : [];
		const alreadyMigrated = got[MIGRATION_DONE_KEY] === true;

		const newShape = raw.filter(isNewShape);
		const droppedCount = raw.length - newShape.length;

		if (droppedCount > 0) {
			// Persist the cleaned list AND mark the migration as done so we
			// don't re-trigger the notice on every popup open after the
			// first one.
			await chrome.storage.local.set({
				[PERSONAS_KEY]: newShape,
				[MIGRATION_DONE_KEY]: true,
				[MIGRATION_PENDING_NOTICE_KEY]: true,
			});
		} else if (!alreadyMigrated) {
			// No legacy entries AND the migration flag was never set. Set
			// it now so future reads short-circuit.
			await chrome.storage.local.set({ [MIGRATION_DONE_KEY]: true });
		}
		return newShape;
	} catch (_) {
		return [];
	}
}

/** Replace the entire persona list. */
export async function savePersonas(personas) {
	const safe = (personas || []).filter(isNewShape);
	await chrome.storage.local.set({ [PERSONAS_KEY]: safe });
}

/** Add one persona. Generates an id + createdAt if missing. */
export async function addPersona(p) {
	const list = await loadPersonas();
	const stamped = {
		id: p.id || `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
		createdAt: p.createdAt || Date.now(),
		...p,
		rules: normalizeRules(p.rules),
	};
	if (!isNewShape(stamped)) {
		throw new Error("Invalid persona shape — needs name, sub, and 1+ samples.");
	}
	await savePersonas([...list, stamped]);
	return stamped;
}

/** Update one persona by id. Only the passed fields are changed. */
export async function updatePersona(id, patch) {
	const list = await loadPersonas();
	const next = list.map((p) => {
		if (p.id !== id) return p;
		const merged = { ...p, ...patch };
		if (patch && Object.prototype.hasOwnProperty.call(patch, "rules")) {
			merged.rules = normalizeRules(patch.rules);
		}
		return merged;
	});
	await savePersonas(next);
	return next.find((p) => p.id === id) || null;
}

/** Remove a persona by id. Idempotent. */
export async function removePersona(id) {
	const list = await loadPersonas();
	await savePersonas(list.filter((p) => p.id !== id));
}

/**
 * Returns true the FIRST time the UI checks after a migration wiped legacy
 * personas. Clears the flag so the notice only renders once. The popup
 * should call this on open and show a banner if true.
 */
export async function consumeMigrationNotice() {
	const got = await chrome.storage.local.get(MIGRATION_PENDING_NOTICE_KEY);
	if (got[MIGRATION_PENDING_NOTICE_KEY] === true) {
		await chrome.storage.local.remove(MIGRATION_PENDING_NOTICE_KEY);
		return true;
	}
	return false;
}
