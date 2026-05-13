// ===== Premium module =====
// Daily-generation gating + license validation. Lives in its own module
// so the generate module can check status / increment counts without
// importing back into background.js (which itself imports generate).
//
// Storage keys read/written here:
//   isPremium, licenseKey, licenseHash, licenseValidatedAt
//   dailyGenerations, dailyGenerationDate

export const FREE_DAILY_LIMIT = 15;

// Bypasses PRO/limit gates while we're pre-launch. Flip to false before
// shipping so daily caps + Premium-only features re-engage.
export const DEV_NO_PRO_GATES = true;

const LICENSE_SALT = "KarmaFarm_v2_salt";
const VALID_KEY_HASHES = [
  // SHA-256(key + salt) entries go here once we issue real licenses.
];

async function hashLicenseKey(key) {
  const data = new TextEncoder().encode(key + LICENSE_SALT);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Once-per-day re-check of a previously-validated license. Returns the
 *  new isPremium boolean; if the hash no longer matches the allowlist we
 *  flip the persisted isPremium back to false. */
async function revalidatePremium(data) {
  if (!data.isPremium || !data.licenseKey) return data.isPremium;

  const validatedAt = data.licenseValidatedAt || "";
  const today = new Date().toISOString().slice(0, 10);
  if (validatedAt.slice(0, 10) === today) return true;

  const hash = await hashLicenseKey(data.licenseKey);
  if (VALID_KEY_HASHES.length > 0 && !VALID_KEY_HASHES.includes(hash)) {
    await chrome.storage.local.set({ isPremium: false });
    return false;
  }

  await chrome.storage.local.set({ licenseValidatedAt: new Date().toISOString() });
  return true;
}

/** Resolve current premium + daily-quota state in one read. Honors the
 *  DEV_NO_PRO_GATES override so every caller (generate handler, popup
 *  status query, premium-gated features) reads the same flag. */
export async function getPremiumStatus() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      ["isPremium", "dailyGenerations", "dailyGenerationDate", "licenseKey", "licenseValidatedAt"],
      async (data) => {
        const today = new Date().toISOString().slice(0, 10);
        let count = data.dailyGenerations || 0;
        if (data.dailyGenerationDate !== today) count = 0;

        if (DEV_NO_PRO_GATES) {
          resolve({
            isPremium: true,
            dailyGenerations: count,
            dailyLimit: Infinity,
            limitReached: false,
          });
          return;
        }

        let premium = !!data.isPremium;
        if (premium) premium = await revalidatePremium(data);

        resolve({
          isPremium: premium,
          dailyGenerations: count,
          dailyLimit: FREE_DAILY_LIMIT,
          limitReached: !premium && count >= FREE_DAILY_LIMIT,
        });
      }
    );
  });
}

/** Bumps the day-stamped counter used by the free-tier limit. Called by
 *  handleGenerate after a successful LLM response. */
export async function incrementGenerationCount() {
  const today = new Date().toISOString().slice(0, 10);
  return new Promise((resolve) => {
    chrome.storage.local.get(["dailyGenerations", "dailyGenerationDate"], (data) => {
      let count = data.dailyGenerations || 0;
      if (data.dailyGenerationDate !== today) count = 0;
      count++;
      chrome.storage.local.set({ dailyGenerations: count, dailyGenerationDate: today }, () => {
        resolve(count);
      });
    });
  });
}

// ===== Message handlers (registered in MESSAGE_HANDLERS) =====

export async function handleGetPremiumStatus() {
  return await getPremiumStatus();
}

export async function handleValidateLicense({ licenseKey }) {
  if (!licenseKey) return { valid: false, error: "No key provided." };

  const keyPattern = /^KF-[A-Za-z0-9]{17,}$/;
  if (!keyPattern.test(licenseKey)) {
    return { valid: false, error: "Invalid key format." };
  }

  const hash = await hashLicenseKey(licenseKey);
  if (VALID_KEY_HASHES.length > 0 && !VALID_KEY_HASHES.includes(hash)) {
    return { valid: false, error: "Invalid license key." };
  }

  await chrome.storage.local.set({
    licenseKey,
    isPremium: true,
    licenseHash: hash,
    licenseValidatedAt: new Date().toISOString(),
  });

  return { valid: true };
}
