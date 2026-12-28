import { describe, expect, it } from "vitest";
import {
  createSetupAuthorization,
  setupTokenDigest,
  verifySetupAuthorization,
  verifySetupToken,
} from "../../src/auth/setup";
import { encodeBase64Url } from "../../src/auth/credentials";

const sessionKey = "YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8";
const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const verifier = "HZYAzRqymAVzDuOlP_WRf8SVQimYG1j547UlGGpS4P4";

describe("setup authorization credentials", () => {
  it("uses the domain-separated verifier and strict 32-byte token format", async () => {
    expect(encodeBase64Url((await setupTokenDigest(token))!)).toBe(verifier);
    expect(await verifySetupToken(token, verifier)).toBe(true);
    expect(await verifySetupToken(`${token}=`, verifier)).toBe(false);
    expect(await verifySetupToken(token.slice(1), verifier)).toBe(false);
    expect(await verifySetupToken("A".repeat(43), verifier)).toBe(false);
  });

  it("rejects tampered, expired, and future setup cookies", async () => {
    const created = await createSetupAuthorization(sessionKey, 1000);
    expect(await verifySetupAuthorization(`bp_setup=${created.cookie}`, sessionKey, 1001)).toEqual(created.kdf);
    expect(await verifySetupAuthorization(`bp_setup=${created.cookie}x`, sessionKey, 1001)).toBeUndefined();
    expect(await verifySetupAuthorization(`bp_setup=${created.cookie}`, sessionKey, 1600)).toBeUndefined();
    expect(await verifySetupAuthorization(`bp_setup=${created.cookie}`, sessionKey, 999)).toBeUndefined();
  });
});
