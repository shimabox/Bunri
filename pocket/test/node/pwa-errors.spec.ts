import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../../public/api.js";
import { clearMediaErrorMessage, errorMessage, MEDIA_ERROR_MESSAGE } from "../../public/errors.js";

describe("PWA API errors", () => {
  it("uses one unauthorized callback and clears authenticated state on 401", async () => {
    const unauthorized = vi.fn();
    const api = new ApiClient({ onUnauthorized: unauthorized, fetch: async () => new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED" } }), { status: 401 }) });
    await expect(api.library()).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(unauthorized).toHaveBeenCalledOnce();
  });

  it("preserves retry-after and handles credential failures separately", async () => {
    const unauthorized = vi.fn();
    const api = new ApiClient({ onUnauthorized: unauthorized, fetch: async () => new Response(JSON.stringify({ error: { code: "INVALID_CREDENTIALS" } }), { status: 401, headers: { "Retry-After": "7" } }) });
    await expect(api.login("secret-value")).rejects.toMatchObject({ retryAfter: 7, code: "INVALID_CREDENTIALS" });
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it("completes logout on 401 but keeps service and network failures retryable", async () => {
    const unauthorized = vi.fn();
    const alreadyLoggedOut = new ApiClient({
      onUnauthorized: unauthorized,
      fetch: async () => new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED" } }), { status: 401 }),
    });
    await expect(alreadyLoggedOut.logout()).resolves.toBeUndefined();
    expect(unauthorized).toHaveBeenCalledOnce();

    const unavailable = new ApiClient({
      fetch: async () => new Response(JSON.stringify({ error: { code: "STORAGE_UNAVAILABLE" } }), { status: 503 }),
    });
    await expect(unavailable.logout()).rejects.toMatchObject({ status: 503, code: "STORAGE_UNAVAILABLE" });

    const offline = new ApiClient({ fetch: async () => { throw new TypeError("offline"); } });
    await expect(offline.logout()).rejects.toMatchObject({ status: 0, code: "NETWORK_ERROR" });
  });

  it("maps rate limits and unknown errors to safe Japanese text", () => {
    expect(errorMessage(new ApiError(429, "LOGIN_THROTTLED", 4))).toContain("一時停止");
    expect(errorMessage(new Error("private internal detail"))).toBe("問題が発生しました。時間をおいてもう一度お試しください。");
    expect(errorMessage(new Error("private internal detail"))).not.toContain("private internal detail");
  });

  it("clears only the media loading error after a source recovers", () => {
    expect(clearMediaErrorMessage(MEDIA_ERROR_MESSAGE)).toBe("");
    expect(clearMediaErrorMessage("セッションの有効期限が切れました。もう一度ログインしてください。")).toBe("セッションの有効期限が切れました。もう一度ログインしてください。");
    expect(clearMediaErrorMessage("再生を開始できませんでした。もう一度「再生」を押してください。")).toBe("再生を開始できませんでした。もう一度「再生」を押してください。");
  });
});
