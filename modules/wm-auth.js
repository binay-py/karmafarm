// =============================================================================
// WebmatricesAuth — KarmaFarm ESM client for the centralized v2 entitlements
// endpoint.
//
// Hits GET /api/v2/me/entitlements?app=karmafarm live on every check.
// No caching — cookie state on webmatrices.com is the only source of truth,
// so logout/ban/upgrade events take effect on the very next popup open.
// In-flight coalescing ensures a render storm only fires one network call.
//
// v2 contract (see /api/v2/me/entitlements):
//   200: { entitlements: [{ tier, source, expires_at,
//                           usage_count, quota_limit, remaining }] }
//   401: not signed in
//
// Returned shape (preserved for popup.js + background.js consumers):
//   { authenticated, usage: { isPaid }, entitlements?, reason? }
//   isPaid = entitlements.some(e => e.tier === "premium")
// =============================================================================

import { WMEnv } from "./wm-env.js";

export class WebmatricesAuth {
  constructor() {
    this.baseUrl = WMEnv.BASE_URL;
    this.toolSlug = WMEnv.TOOL_SLUG;
    this.toolPath = WMEnv.TOOL_PATH;
    /** @type {Promise<object> | null} */
    this._inflight = null;
  }

  /** Hit /api/v2/me/entitlements live, scoped to KarmaFarm's app slug.
   *  Returns: { authenticated, usage: { isPaid }, entitlements?, reason? }
   *  reason ∈ { unauthenticated, server_error, network_error } */
  async checkAuth() {
    if (this._inflight) return this._inflight;
    this._inflight = this._fetch().finally(() => { this._inflight = null; });
    return this._inflight;
  }

  async _fetch() {
    try {
      const url = `${this.baseUrl}/api/v2/me/entitlements?app=${encodeURIComponent(this.toolSlug)}`;
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: await WMEnv.fetchHeaders(),
      });
      if (response.status === 401) {
        return {
          authenticated: false,
          reason: "unauthenticated",
          error: "Sign in required.",
        };
      }
      if (!response.ok) {
        return {
          authenticated: false,
          reason: "server_error",
          error: `Auth server returned ${response.status}`,
        };
      }
      const data = await response.json();
      const entitlements = Array.isArray(data?.entitlements) ? data.entitlements : [];
      const isPaid = entitlements.some((e) => e?.tier === "premium");
      return {
        authenticated: true,
        usage: { isPaid },
        entitlements,
      };
    } catch (error) {
      console.error("[wm-auth] check failed:", error);
      return {
        authenticated: false,
        reason: "network_error",
        error: "Cannot connect to webmatrices.com",
      };
    }
  }

  getLoginUrl()    { return WMEnv.urls.login; }
  getCheckoutUrl() { return WMEnv.urls.checkout; }
  getBaseUrl()     { return this.baseUrl; }
  openLoginPage()    { chrome.tabs.create({ url: this.getLoginUrl() }); }
  openCheckoutPage() { chrome.tabs.create({ url: this.getCheckoutUrl() }); }
}
