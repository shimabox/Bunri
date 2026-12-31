export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {number | null} retryAfter */
  constructor(status, code, retryAfter = null) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export class ApiClient {
  /** @param {{fetch?: typeof fetch, onUnauthorized?: () => void}} [options] */
  constructor(options = {}) {
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.onUnauthorized = options.onUnauthorized ?? (() => undefined);
  }

  async authParams() {
    return /** @type {{schema_version: number, kdf: import("./crypto.js").KdfParameters}} */ (
      await this.request("/api/v1/auth/params")
    );
  }

  async setupStatus() {
    return /** @type {{schema_version: number, state: string}} */ (
      await this.request("/api/v1/setup/status", {}, { notifyUnauthorized: false })
    );
  }

  /** @param {string} setupToken */
  async authorizeSetup(setupToken) {
    return /** @type {{schema_version: number, kdf: import("./crypto.js").KdfParameters}} */ (
      await this.request("/api/v1/setup/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setup_token: setupToken }),
      }, { notifyUnauthorized: false })
    );
  }

  /** @param {string} derivedKey */
  async completeSetup(derivedKey) {
    return /** @type {{schema_version: number, upload_token: string}} */ (
      await this.request("/api/v1/setup/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ derived_key: derivedKey }),
      }, { notifyUnauthorized: false })
    );
  }

  /** @param {string} derivedKey */
  async login(derivedKey) {
    await this.request("/api/v1/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ derived_key: derivedKey }),
    });
  }

  async logout() {
    try {
      await this.request("/api/v1/session", { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
  }

  async logoutAllSessions() {
    await this.request("/api/v1/sessions", { method: "DELETE" });
  }

  async version() {
    const value = await this.request("/api/v1/version");
    if (value === null || typeof value !== "object") throw new ApiError(422, "INVALID_DOCUMENT");
    const result = /** @type {{schema_version?: unknown, version?: unknown}} */ (value);
    if (result.schema_version !== 1 || typeof result.version !== "string" || result.version.length < 1 || result.version.length > 64) {
      throw new ApiError(422, "INVALID_DOCUMENT");
    }
    return /** @type {{schema_version: 1, version: string}} */ (result);
  }

  /** @param {string} derivedKey */
  async rotateUploadToken(derivedKey) {
    return /** @type {{schema_version: number, upload_token: string}} */ (await this.request("/api/v1/upload-token/rotate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ derived_key: derivedKey }),
    }));
  }

  /** @param {{currentDerivedKey: string, kdf: import("./crypto.js").KdfParameters, derivedKey: string}} change */
  async changePassword(change) {
    await this.request("/api/v1/password/change", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_derived_key: change.currentDerivedKey, kdf: change.kdf, derived_key: change.derivedKey }),
    });
  }

  /** @param {AbortSignal} [signal] */
  async library(signal) {
    return /** @type {import("./library.js").LibraryDocument} */ (await this.request("/api/v1/library", { signal }));
  }

  /** @param {AbortSignal} [signal] */
  async libraryOrEmpty(signal) {
    try {
      return await this.library(signal);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.code === "NOT_FOUND") {
        return /** @type {import("./library.js").LibraryDocument} */ ({ schema_version: "1.0", songs: [] });
      }
      throw error;
    }
  }

  /** @param {string} songId @param {AbortSignal} [signal] */
  async manifest(songId, signal) {
    return /** @type {import("./library.js").ManifestDocument} */ (
      await this.request(`/api/v1/tracks/${encodeURIComponent(songId)}/manifest`, { signal })
    );
  }

  /** @param {string} path @param {RequestInit} [init] @param {{notifyUnauthorized?: boolean}} [options] */
  async request(path, init = {}, options = {}) {
    let response;
    try {
      response = await this.fetch(path, { ...init, credentials: "same-origin", headers: { Accept: "application/json", ...init.headers } });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new ApiError(0, "NETWORK_ERROR");
    }
    if (response.ok) {
      if (response.status === 204) return undefined;
      try { return await response.json(); } catch { throw new ApiError(422, "INVALID_DOCUMENT"); }
    }
    let code = "UNKNOWN_ERROR";
    try {
      const body = /** @type {{error?: {code?: unknown}}} */ (await response.json());
      if (typeof body.error?.code === "string") code = body.error.code;
    } catch { /* A safe fallback is used below. */ }
    const rawRetry = response.headers.get("Retry-After");
    const retryAfter = rawRetry !== null && /^\d+$/.test(rawRetry) ? Number(rawRetry) : null;
    if (response.status === 401 && code !== "INVALID_CREDENTIALS" && options.notifyUnauthorized !== false) this.onUnauthorized();
    throw new ApiError(response.status, code, retryAfter);
  }
}
