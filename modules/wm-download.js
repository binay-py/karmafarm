// =============================================================================
// DownloadClient — KarmaFarm ESM wrapper around
// webmatrices-extension-core/utils/download-client.js.
//
// POSTs /api/extension/download to record meterable events server-side.
// Even though KarmaFarm is paid-only (no free quota), we still call this so
// the dashboard can show per-user usage and we can debug "broken since X"
// reports with extensionVersion in the payload.
//
// Return shape:
//   { ok: true,  eventId, used, limit }                    — counted, may proceed
//   { ok: false, reason: "quota_exhausted", limit, used,
//                resetsAt, upgradeUrl }                    — server denied (e.g. unpaid)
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
   *  server can return 429 quota_exhausted in time to abort. */
  async recordDownload({ eventKind, payload, extensionVersion }) {
    if (!eventKind) return { ok: false, error: "eventKind required" };
    try {
      const response = await fetch(`${this.baseUrl}/api/extension/download`, {
        method: "POST",
        credentials: "include",
        headers: WMEnv.fetchHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          eventKind,
          payload: payload || {},
          extensionVersion: extensionVersion || null,
        }),
      });

      const text = await response.text();
      let data;
      try { data = JSON.parse(text); }
      catch { return { ok: false, error: `Bad response (HTTP ${response.status})` }; }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          reason: data?.reason,
          error: data?.error || `Request failed (HTTP ${response.status})`,
          limit: data?.limit,
          used: data?.used,
          resetsAt: data?.resetsAt,
          upgradeUrl: data?.upgradeUrl,
        };
      }
      return data;
    } catch (err) {
      return { ok: false, error: err.message || "Network error" };
    }
  }
}
