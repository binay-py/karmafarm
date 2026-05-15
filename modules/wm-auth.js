// =============================================================================
// WebmatricesAuth — KarmaFarm ESM wrapper around
// webmatrices-extension-core/utils/auth.js.
//
// Hits GET /api/extension/validate?toolSlug=karmafarm live on every check.
// No caching — cookie state on webmatrices.com is the only source of truth,
// so logout/ban/upgrade events take effect on the very next popup open.
// In-flight coalescing ensures a render storm only fires one network call.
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

  /** Hit /api/extension/validate live, scoped to KarmaFarm's toolSlug.
   *  Server returns: { authenticated, user?, usage?, reason? }
   *  reason ∈ { unauthenticated, banned, origin_unauthorized,
   *             extension_unregistered, missing_tool_slug,
   *             server_error, network_error } */
  async checkAuth() {
    if (this._inflight) return this._inflight;
    this._inflight = this._fetch().finally(() => { this._inflight = null; });
    return this._inflight;
  }

  async _fetch() {
    try {
      const url = `${this.baseUrl}/api/extension/validate?toolSlug=${encodeURIComponent(this.toolSlug)}`;
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: WMEnv.fetchHeaders(),
      });
      if (!response.ok) {
        return {
          authenticated: false,
          reason: response.status === 401 ? "unauthenticated" : "server_error",
          error: `Auth server returned ${response.status}`,
        };
      }
      return await response.json();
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
