// =============================================================================
// DownloadClient — KarmaFarm ESM client for the centralized v2 usage endpoint.
//
// POSTs /api/v2/usage to record meterable events server-side. Even though
// KarmaFarm is paid-only (no free quota), we still call this so the
// dashboard can show per-user usage and we can debug "broken since X"
// reports with extensionVersion in the metadata.
//
// v2 contract (see /api/v2/usage):
//   body: { app_slug, action, metadata, tier }
//   200: { logged: true, entitlement_after: { tier, usage_count,
//          quota_limit, remaining, source } | null }
//   402: { logged: true, entitlement_after }    — status IS the signal
//   429: { error: { code: "RATE_LIMITED", resets_at } }
//
// Return shape (preserved for background.js consumers):
//   { ok: true,  eventId, used, limit, entitlement }       — counted, may proceed
//   { ok: false, reason: "quota_exhausted", limit, used,
//                resetsAt, upgradeUrl }                    — server denied (402)
//   { ok: false, reason: "rate_limited", resetsAt }        — 429
//   { ok: false, reason: "unauthenticated" | ... }         — auth/server failure
//   { ok: false, error }                                   — network error
// =============================================================================

import { WMEnv } from "./wm-env.js";

export class DownloadClient {
  constructor() {
    this.baseUrl = WMEnv.BASE_URL;
    this.toolSlug = WMEnv.TOOL_SLUG;
  }

  /** Record a meterable event. Call BEFORE doing the actual work so the
   *  server can return 402/429 in time to abort. */
  async recordDownload({ eventKind, payload, extensionVersion }) {
    if (!eventKind) return { ok: false, error: "eventKind required" };
    try {
      const response = await fetch(`${this.baseUrl}/api/v2/usage`, {
        method: "POST",
        credentials: "include",
        headers: await WMEnv.fetchHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          app_slug: this.toolSlug,
          action: "tool.invoked",
          metadata: {
            eventKind,
            ...(payload || {}),
            extensionVersion: extensionVersion || null,
          },
          // 'paid' is the only paid tier since the 2026-06-10 collapse —
          // server 402s when the user lacks a paid entitlement.
          tier: "paid",
        }),
      });

      const text = await response.text();
      let data;
      try { data = JSON.parse(text); }
      catch { return { ok: false, error: `Bad response (HTTP ${response.status})` }; }

      const ent = data?.entitlement_after || null;

      if (response.status === 402) {
        // Quota exhausted / no premium entitlement. Status code IS the signal.
        return {
          ok: false,
          status: 402,
          reason: "quota_exhausted",
          error: "Premium required.",
          limit: ent?.quota_limit,
          used: ent?.usage_count,
          upgradeUrl: WMEnv.urls.checkout,
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          status: 429,
          reason: "rate_limited",
          error: data?.error?.code || "Rate limited.",
          resetsAt: data?.error?.resets_at,
        };
      }
      if (response.status === 401) {
        return {
          ok: false,
          status: 401,
          reason: "unauthenticated",
          error: "Sign in required.",
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          reason: "server_error",
          error: data?.error?.code || `Request failed (HTTP ${response.status})`,
        };
      }

      // 200 OK — counted.
      return {
        ok: true,
        used: ent?.usage_count,
        limit: ent?.quota_limit,
        entitlement: ent,
      };
    } catch (err) {
      return { ok: false, error: err.message || "Network error" };
    }
  }
}
