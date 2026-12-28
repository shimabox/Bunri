import { describe, expect, it } from "vitest";
import { deriveKey, encodeBase64Url } from "../../public/crypto.js";
import { formatTiming, loginWithPassword, timingDebugEnabled } from "../../public/auth.js";

const kdf = { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 };
const password = "bunri-pocket-test-passphrase";
const expected = "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts";

describe("PWA password derivation", () => {
  it("derives the auth fixture vector as 32-byte unpadded base64url from UTF-8", async () => {
    const result = await deriveKey(password, kdf);
    expect(result.derivedKey).toBe(expected);
    expect(result.derivedKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.derivedKey).not.toContain("=");
    expect(encodeBase64Url(new TextEncoder().encode("日本語"))).toBe("5pel5pys6Kqe");
  });

  it("rejects KDF parameter drift", async () => {
    await expect(deriveKey(password, { ...kdf, iterations: 599999 })).rejects.toThrow("UNSUPPORTED_KDF");
  });

  it("enables timing only for the explicit query value", () => {
    expect(timingDebugEnabled("?debug=timing")).toBe(true);
    expect(timingDebugEnabled("?debug=false")).toBe(false);
    expect(timingDebugEnabled("")).toBe(false);
    expect(formatTiming(123.6)).toBe("鍵の確認処理: 124 ms");
  });

  it.each([false, true])("does not log secrets and controls timing display when debug=%s", async (debug) => {
    const logs: unknown[][] = [];
    const originalLog = console.log;
    console.log = (...values: unknown[]) => { logs.push(values); };
    const timings: number[] = [];
    let received = "";
    try {
      await loginWithPassword({
        password,
        debug,
        api: { authParams: async () => ({ kdf }), login: async (value) => { received = value; } },
        derive: async () => ({ derivedKey: expected, elapsedMs: 42.4 }),
        onTiming: (value) => timings.push(value),
      });
    } finally { console.log = originalLog; }
    expect(received).toBe(expected);
    expect(timings).toEqual(debug ? [42.4] : []);
    expect(JSON.stringify(logs)).not.toContain(password);
    expect(JSON.stringify(logs)).not.toContain(expected);
  });

  it("reports debug timing after a failed login without logging secrets", async () => {
    const timings: number[] = [];
    const log = console.log;
    const logs: unknown[][] = [];
    console.log = (...values: unknown[]) => { logs.push(values); };
    try {
      await expect(loginWithPassword({
        password,
        debug: true,
        api: { authParams: async () => ({ kdf }), login: async () => { throw new Error("INVALID_CREDENTIALS"); } },
        derive: async () => ({ derivedKey: expected, elapsedMs: 51 }),
        onTiming: (value) => timings.push(value),
      })).rejects.toThrow("INVALID_CREDENTIALS");
    } finally { console.log = log; }
    expect(timings).toEqual([51]);
    expect(JSON.stringify(logs)).not.toContain(password);
    expect(JSON.stringify(logs)).not.toContain(expected);
  });
});
