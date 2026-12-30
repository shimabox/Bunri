import { beforeEach, describe, expect, it, vi } from "vitest";
import libraryDocument from "../../fixtures/protocol-v1/valid/library-v1.json";
import { decodeBase64Url, encodeBase64Url, sha256Utf8 } from "../../src/auth/credentials";
import { passwordMacDigest } from "../../src/auth/password-mac";
import { createSession } from "../../src/auth/session";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { AUTH_KEY, LIBRARY_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import { changePassword } from "../../src/routes/password-change";
import type { ObjectCondition, ObjectMetadata, StoredObject } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, derivedKey, fixtureEnv, reauthThrottleKey, seedAuth, uploadToken } from "../helpers/worker-fixture";

const origin = "https://example.test";
const changeUrl = `${origin}/api/v1/password/change`;
const newSalt = "EBESExQVFhcYGRobHB0eHw";
const newDerivedKey = "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI";
const wrongDerivedKey = encodeBase64Url(new Uint8Array(32));
const fixedKdf = { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: newSalt, dk_len: 32 };
const allowedEnv: Env = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) } };
const testWorker = worker as unknown as { fetch(request: Request, env: Env): Promise<Response> };

interface ChangeOptions {
  cookie?: string | null;
  origin?: string | null;
  body?: string;
  headers?: Record<string, string>;
}

describe("password change", () => {
  let cookie: string;

  beforeEach(async () => {
    await seedAuth();
    await fixtureEnv.POCKET_BUCKET.delete(LIBRARY_KEY);
    cookie = await sessionCookieFor(1);
  });

  it("allows only POST", async () => {
    for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
      const response = await fetchWorker(new Request(changeUrl, { method, headers: { Origin: origin, Cookie: cookie } }));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  it("requires a same-origin Origin before the session, and a valid session cookie", async () => {
    const before = await authText();
    for (const options of [{ origin: null }, { origin: "https://evil.test" }, { origin: "null" }, { origin: null, cookie: null }]) {
      const response = await fetchWorker(changeRequest({ cookie, ...options }));
      expect(response.status, JSON.stringify(options)).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "ORIGIN_MISMATCH" } });
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }

    const bearer = { Authorization: `Bearer ${uploadToken}` };
    const rejected: ChangeOptions[] = [
      { cookie: null },
      { cookie: null, headers: bearer },
      { cookie: "bp_session=invalid" },
      { cookie: await sessionCookieFor(2) },
      { cookie: null, headers: { "Content-Type": "text/plain" } },
    ];
    for (const options of rejected) {
      const response = await fetchWorker(changeRequest(options));
      expect(response.status, JSON.stringify(options)).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    }
    expect(await authText()).toBe(before);
  });

  it("never creates or repairs auth", async () => {
    await fixtureEnv.POCKET_BUCKET.delete(AUTH_KEY);
    const absent = await fetchWorker(changeRequest({ cookie }));
    expect(absent.status).toBe(503);
    expect(await absent.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(await fixtureEnv.POCKET_BUCKET.head(AUTH_KEY)).toBeNull();

    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, "not-json");
    const broken = await fetchWorker(changeRequest({ cookie }));
    expect(broken.status).toBe(503);
    expect(await broken.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(await authText()).toBe("not-json");

    const unreadable = await memoryStore(FailingStore);
    unreadable.failGet = true;
    const readFailure = await changePassword(changeRequest({ cookie }), allowedEnv, unreadable);
    expect(readFailure.status).toBe(503);
    expect(await readFailure.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
  });

  it("applies the bounded JSON contract, including the declared body length", async () => {
    const body = changeBody();
    const length = byteLength(body);
    let pulled = false;
    const cases: Array<[string, ChangeOptions | Request, number, string]> = [
      ["other content type", { headers: { "Content-Type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["content type with a parameter", { headers: { "Content-Type": "application/json; charset=utf-8" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["missing length", streamRequest(cookie, new TextEncoder().encode(body)), 411, "LENGTH_REQUIRED"],
      ["non-decimal length", { headers: { "Content-Length": "0x10" } }, 400, "BAD_REQUEST"],
      ["signed length", { headers: { "Content-Length": "-1" } }, 400, "BAD_REQUEST"],
      ["zero length", { headers: { "Content-Length": "0" } }, 400, "BAD_REQUEST"],
      ["declared length over the limit", streamRequest(cookie, unreadBody(() => { pulled = true; }), "4097"), 413, "PAYLOAD_TOO_LARGE"],
      ["body over the limit", streamRequest(cookie, new Uint8Array(4097).fill(0x20), "100"), 413, "PAYLOAD_TOO_LARGE"],
      ["body longer than declared", { headers: { "Content-Length": String(length - 1) } }, 400, "BAD_REQUEST"],
      ["body shorter than declared", { headers: { "Content-Length": String(length + 1) } }, 400, "BAD_REQUEST"],
      ["malformed JSON", { body: "{" }, 400, "BAD_REQUEST"],
      ["array body", { body: "[]" }, 400, "BAD_REQUEST"],
    ];
    await expectRejectedWithoutChange(cookie, cases);
    expect(pulled).toBe(false);
  });

  it("accepts exactly the three keys with canonical values", async () => {
    const cases: Array<[string, ChangeOptions, number, string]> = [
      ["missing current_derived_key", { body: JSON.stringify({ kdf: fixedKdf, derived_key: newDerivedKey }) }, 400, "BAD_REQUEST"],
      ["missing derived_key", { body: JSON.stringify({ current_derived_key: derivedKey, kdf: fixedKdf }) }, 400, "BAD_REQUEST"],
      ["missing kdf", { body: JSON.stringify({ current_derived_key: derivedKey, derived_key: newDerivedKey }) }, 400, "BAD_REQUEST"],
      ["extra top-level key", { body: changeBody({ password: "x" }) }, 400, "BAD_REQUEST"],
      ["login body", { body: JSON.stringify({ derived_key: derivedKey }) }, 400, "BAD_REQUEST"],
      ["current_derived_key is not a string", { body: changeBody({ current_derived_key: 32 }) }, 400, "BAD_REQUEST"],
      ["derived_key is not a string", { body: changeBody({ derived_key: 32 }) }, 400, "BAD_REQUEST"],
      ["kdf is not an object", { body: changeBody({ kdf: [] }) }, 400, "BAD_REQUEST"],
      ["missing kdf key", { body: changeBody({ kdf: { name: fixedKdf.name, iterations: 600000, salt: newSalt } }) }, 400, "BAD_REQUEST"],
      ["extra kdf key", { body: changeBody({ kdf: { ...fixedKdf, hash: "SHA-256" } }) }, 400, "BAD_REQUEST"],
      ["iterations is a string", { body: changeBody({ kdf: { ...fixedKdf, iterations: "600000" } }) }, 400, "BAD_REQUEST"],
      ["dk_len is a string", { body: changeBody({ kdf: { ...fixedKdf, dk_len: "32" } }) }, 400, "BAD_REQUEST"],
      ["name is not a string", { body: changeBody({ kdf: { ...fixedKdf, name: null } }) }, 400, "BAD_REQUEST"],
      ["salt is not a string", { body: changeBody({ kdf: { ...fixedKdf, salt: 16 } }) }, 400, "BAD_REQUEST"],
      ["type error before an unsupported KDF", { body: changeBody({ kdf: { ...fixedKdf, iterations: 1 }, current_derived_key: 32 }) }, 400, "BAD_REQUEST"],
      ["more iterations", { body: changeBody({ kdf: { ...fixedKdf, iterations: 600001 } }) }, 422, "UNSUPPORTED_KDF"],
      ["fewer iterations", { body: changeBody({ kdf: { ...fixedKdf, iterations: 599999 } }) }, 422, "UNSUPPORTED_KDF"],
      ["other KDF name", { body: changeBody({ kdf: { ...fixedKdf, name: "PBKDF2-HMAC-SHA512" } }) }, 422, "UNSUPPORTED_KDF"],
      ["other dk_len", { body: changeBody({ kdf: { ...fixedKdf, dk_len: 16 } }) }, 422, "UNSUPPORTED_KDF"],
      ["unsupported KDF before the encodings", { body: changeBody({ kdf: { ...fixedKdf, iterations: 1, salt: "not base64url!" }, current_derived_key: "AA" }) }, 422, "UNSUPPORTED_KDF"],
      ["salt of 15 bytes", { body: changeBody({ kdf: { ...fixedKdf, salt: encodeBase64Url(new Uint8Array(15)) } }) }, 400, "BAD_REQUEST"],
      ["salt of 17 bytes", { body: changeBody({ kdf: { ...fixedKdf, salt: encodeBase64Url(new Uint8Array(17)) } }) }, 400, "BAD_REQUEST"],
      ["padded salt", { body: changeBody({ kdf: { ...fixedKdf, salt: `${newSalt}==` } }) }, 400, "BAD_REQUEST"],
      ["non-canonical salt", { body: changeBody({ kdf: { ...fixedKdf, salt: `${newSalt.slice(0, -1)}x` } }) }, 400, "BAD_REQUEST"],
      ["derived_key of 31 bytes", { body: changeBody({ derived_key: encodeBase64Url(new Uint8Array(31)) }) }, 400, "BAD_REQUEST"],
      ["derived_key of 33 bytes", { body: changeBody({ derived_key: encodeBase64Url(new Uint8Array(33)) }) }, 400, "BAD_REQUEST"],
      ["non-canonical derived_key", { body: changeBody({ derived_key: `${newDerivedKey.slice(0, -1)}J` }) }, 400, "BAD_REQUEST"],
      ["current_derived_key of 31 bytes", { body: changeBody({ current_derived_key: encodeBase64Url(new Uint8Array(31)) }) }, 400, "BAD_REQUEST"],
      ["current_derived_key of 33 bytes", { body: changeBody({ current_derived_key: encodeBase64Url(new Uint8Array(33)) }) }, 400, "BAD_REQUEST"],
      ["non-canonical current_derived_key", { body: changeBody({ current_derived_key: `${derivedKey.slice(0, -1)}t` }) }, 400, "BAD_REQUEST"],
    ];
    await expectRejectedWithoutChange(cookie, cases);
  });

  it("rejects a wrong current password without changing auth or the session, and leaves the login throttle alone", async () => {
    const before = await authText();
    const wrong = await fetchWorker(changeRequest({ cookie, body: changeBody({ current_derived_key: wrongDerivedKey }) }));
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    expect(wrong.headers.get("Set-Cookie")).toBeNull();
    expect(await authText()).toBe(before);
    expect(JSON.parse((await throttleText())!)).toMatchObject({ failures: 1 });
    expect((await fetchWorker(new Request(`${origin}/api/v1/version`, { headers: { Cookie: cookie } }))).status).toBe(200);

    const retried = await fetchWorker(changeRequest({ cookie }));
    expect(retried.status).toBe(429);
    expect(await retried.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(retried.headers.get("Retry-After")).toMatch(/^\d+$/);
    // A long wait keeps the changes throttled for the whole login below.
    await fixtureEnv.POCKET_BUCKET.put(reauthThrottleKey, stableJson({ failures: 7, not_before: new Date(Date.now() + 60_000).toISOString(), updated_at: new Date().toISOString(), version: 1 }));
    const login = await fetchWorker(loginRequest(derivedKey));
    expect(login.status).toBe(204);
    expect(await authText()).toBe(before);
  });

  it("answers a rejecting rate limiter before reading the body and continues when the binding fails", async () => {
    const before = await authText();
    const throttle = await throttleText();
    const limited: string[] = [];
    const rejecting: Env = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async ({ key }) => { limited.push(key); return { success: false }; } } };
    const response = await fetchWorker(changeRequest({ cookie, body: "{" }), rejecting);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect(response.headers.get("Retry-After")).toBe("10");
    expect(limited).toEqual(["api-v1-reauth"]);
    expect(await authText()).toBe(before);
    expect(await throttleText()).toBe(throttle);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const failing: Env = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async () => { throw new Error("binding unavailable"); } } };
      expect((await fetchWorker(changeRequest({ cookie }), failing)).status).toBe(204);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(derivedKey);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(newDerivedKey);
    } finally {
      warn.mockRestore();
    }
  });

  it("answers a waiting throttle without comparing the credentials", async () => {
    const before = await authText();
    const throttle = stableJson({ failures: 3, not_before: new Date(Date.now() + 60_000).toISOString(), updated_at: new Date().toISOString(), version: 1 });
    await fixtureEnv.POCKET_BUCKET.put(reauthThrottleKey, throttle);
    for (const key of [derivedKey, wrongDerivedKey]) {
      const response = await fetchWorker(changeRequest({ cookie, body: changeBody({ current_derived_key: key }) }));
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
      expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
      expect(Number(response.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    }
    expect(await throttleText()).toBe(throttle);
    expect(await authText()).toBe(before);

    await fixtureEnv.POCKET_BUCKET.put(reauthThrottleKey, "not json");
    const unreadable = await fetchWorker(changeRequest({ cookie }));
    expect(unreadable.status).toBe(503);
    expect(await unreadable.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(await authText()).toBe(before);
  });

  it("replaces only the salt, password MAC, and session generation", async () => {
    const seeded = {
      ...authObject,
      kdf: { ...authObject.kdf, future_kdf_field: "kept" },
      password_mac: { ...authObject.password_mac, future_mac_field: "kept" },
      future_field: { value: 7 },
    };
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson(seeded));
    const bearer = { Authorization: `Bearer ${uploadToken}` };
    const capabilities = await (await fetchWorker(new Request(`${origin}/api/v1/upload/capabilities`, { headers: bearer }))).text();

    const response = await fetchWorker(changeRequest({ cookie }));
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("");
    const headers = JSON.stringify([...response.headers]);
    for (const secret of [derivedKey, newDerivedKey, newSalt, authObject.kdf.salt]) expect(headers).not.toContain(secret);

    const expectedMac = await passwordMacDigest(decodeBase64Url(newDerivedKey, 32), fixtureEnv.PASSWORD_PEPPER);
    const text = await authText();
    expect(JSON.parse(text!)).toEqual({
      ...seeded,
      kdf: { ...seeded.kdf, salt: newSalt },
      password_mac: { ...seeded.password_mac, digest: expectedMac },
      session_generation: 2,
    });
    expect(text).toBe(stableJson(JSON.parse(text!)));
    expect(text).not.toContain(newDerivedKey);
    expect(text).not.toContain(derivedKey);
    expect(JSON.parse((await throttleText())!)).toMatchObject({ failures: 0, not_before: null });

    const params = await fetchWorker(new Request(`${origin}/api/v1/auth/params`));
    expect(await params.json()).toEqual({ schema_version: 1, kdf: { ...seeded.kdf, salt: newSalt } });
    // The successful login comes first so the failed one is not answered by the login throttle.
    expect((await fetchWorker(loginRequest(newDerivedKey))).status).toBe(204);
    const stale = await fetchWorker(loginRequest(derivedKey));
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });

    const after = await fetchWorker(new Request(`${origin}/api/v1/upload/capabilities`, { headers: bearer }));
    expect(after.status).toBe(200);
    expect(await after.text()).toBe(capabilities);
  });

  it("keeps the requesting device signed in with a new cookie and signs out every earlier cookie", async () => {
    await fixtureEnv.POCKET_BUCKET.put(LIBRARY_KEY, stableJson(libraryDocument));
    const otherDevice = await sessionCookieFor(1, 60);
    expect(otherDevice).not.toBe(cookie);
    const response = await fetchWorker(changeRequest({ cookie }));
    expect(response.status).toBe(204);
    const setCookie = response.headers.get("Set-Cookie")!;
    expect(setCookie).toMatch(/^bp_session=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=2592000$/);
    const fresh = setCookie.split(";", 1)[0]!;
    expect(fresh).not.toBe(cookie);

    expect((await fetchWorker(new Request(`${origin}/api/v1/library`, { headers: { Cookie: fresh } }))).status).toBe(200);
    expect((await fetchWorker(new Request(`${origin}/api/v1/version`, { headers: { Cookie: fresh } }))).status).toBe(200);

    const proofBody = JSON.stringify({ derived_key: newDerivedKey });
    for (const stale of [cookie, otherDevice]) {
      const requests = [
        new Request(`${origin}/api/v1/library`, { headers: { Cookie: stale } }),
        new Request(`${origin}/api/v1/version`, { headers: { Cookie: stale } }),
        new Request(`${origin}/api/v1/tracks/0123456789ab/manifest`, { headers: { Cookie: stale } }),
        new Request(`${origin}/api/v1/media/0123456789ab/guitar.mp3`, { headers: { Cookie: stale } }),
        new Request(`${origin}/api/v1/session`, { method: "DELETE", headers: { Origin: origin, Cookie: stale } }),
        new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: stale } }),
        new Request(`${origin}/api/v1/upload-token/rotate`, {
          method: "POST",
          headers: { Origin: origin, Cookie: stale, "Content-Type": "application/json", "Content-Length": String(byteLength(proofBody)) },
          body: proofBody,
        }),
        changeRequest({ cookie: stale, body: changeBody({ current_derived_key: newDerivedKey }) }),
      ];
      for (const request of requests) {
        const rejected = await fetchWorker(request);
        expect(rejected.status, request.url).toBe(401);
        expect(await rejected.json(), request.url).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      }
    }
    expect(JSON.parse((await authText())!).session_generation).toBe(2);
    expect((await fetchWorker(new Request(`${origin}/api/v1/session`, { method: "DELETE", headers: { Origin: origin, Cookie: fresh } }))).status).toBe(204);
  });

  it("re-checks the session against the snapshot it writes to", async () => {
    const store = await memoryStore();
    const competing = { ...authObject, session_generation: 2 };
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => { await store.put(AUTH_KEY, stableJson(competing)); };
    const response = await changePassword(changeRequest({ cookie }), allowedEnv, store);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(store.text(AUTH_KEY)).toBe(stableJson(competing));
  });

  it("re-checks the proven password against the snapshot it writes to without another throttle attempt", async () => {
    const store = await memoryStore();
    const competing = {
      ...authObject,
      kdf: { ...authObject.kdf, salt: encodeBase64Url(new Uint8Array(16).fill(7)) },
      password_mac: { ...authObject.password_mac, digest: encodeBase64Url(new Uint8Array(32).fill(9)) },
    };
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => { await store.put(AUTH_KEY, stableJson(competing)); };
    const response = await changePassword(changeRequest({ cookie }), allowedEnv, store);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(store.text(AUTH_KEY)).toBe(stableJson(competing));
    expect(JSON.parse(store.text(reauthThrottleKey)!)).toMatchObject({ failures: 0, not_before: null });
    expect(throttlePuts(store)).toHaveLength(2);
  });

  it("re-evaluates a CAS conflict without losing a rotated token or double-incrementing the generation", async () => {
    const store = await memoryStore();
    const competingDigest = encodeBase64Url(await sha256Utf8("competing-token"));
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => {
      const current = JSON.parse(store.text(AUTH_KEY)!);
      await store.put(AUTH_KEY, stableJson({ ...current, upload_token_hash: { algorithm: "SHA-256", digest: competingDigest }, future_field: "kept" }));
    };
    const response = await changePassword(changeRequest({ cookie }), allowedEnv, store);
    expect(response.status).toBe(204);
    expect(JSON.parse(store.text(AUTH_KEY)!)).toEqual({
      ...authObject,
      kdf: { ...authObject.kdf, salt: newSalt },
      password_mac: { ...authObject.password_mac, digest: await passwordMacDigest(decodeBase64Url(newDerivedKey, 32), fixtureEnv.PASSWORD_PEPPER) },
      upload_token_hash: { algorithm: "SHA-256", digest: competingDigest },
      session_generation: 2,
      future_field: "kept",
    });
    const attempts = authPuts(store);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((put) => put.condition !== undefined && "etagMatches" in put.condition)).toBe(true);
  });

  it("fails closed before reserving an attempt when the pepper cannot be decoded", async () => {
    for (const pepper of ["", "too-short", encodeBase64Url(new Uint8Array(31)), `${fixtureEnv.PASSWORD_PEPPER}=`]) {
      const store = await memoryStore();
      const before = store.text(AUTH_KEY);
      const throttle = store.text(reauthThrottleKey);
      const response = await changePassword(changeRequest({ cookie }), { ...allowedEnv, PASSWORD_PEPPER: pepper }, store);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(store.text(AUTH_KEY)).toBe(before);
      expect(store.text(reauthThrottleKey)).toBe(throttle);
      expect(throttlePuts(store)).toEqual([]);
      expect(authPuts(store)).toEqual([]);
    }
  });

  it("treats an undecodable session key as an unauthenticated request", async () => {
    const store = await memoryStore();
    const before = store.text(AUTH_KEY);
    const throttle = store.text(reauthThrottleKey);
    const response = await changePassword(changeRequest({ cookie }), { ...allowedEnv, SESSION_HMAC_KEY: "invalid" }, store);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect(store.text(AUTH_KEY)).toBe(before);
    expect(store.text(reauthThrottleKey)).toBe(throttle);
  });

  it("still answers 204 and clears the cookie when the new cookie cannot be issued after the write", async () => {
    const store = await memoryStore();
    const env: Env = { ...allowedEnv };
    Object.defineProperty(env, "SESSION_HMAC_KEY", {
      get: () => JSON.parse(store.text(AUTH_KEY)!).session_generation === 1 ? fixtureEnv.SESSION_HMAC_KEY : "invalid",
    });
    const response = await changePassword(changeRequest({ cookie }), env, store);
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe("bp_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
    expect(JSON.parse(store.text(AUTH_KEY)!)).toMatchObject({ session_generation: 2, kdf: { salt: newSalt } });
  });

  it("fails closed at the maximum session generation", async () => {
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson({ ...authObject, session_generation: Number.MAX_SAFE_INTEGER }));
    const before = await authText();
    const response = await fetchWorker(changeRequest({ cookie: await sessionCookieFor(Number.MAX_SAFE_INTEGER) }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(await authText()).toBe(before);
  });

  it("gives up after eight CAS conflicts without changing auth or clearing the cookie", async () => {
    const store = await memoryStore();
    const before = store.text(AUTH_KEY);
    store.conflictKey = AUTH_KEY;
    store.conflicts = 8;
    const response = await changePassword(changeRequest({ cookie }), allowedEnv, store);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(store.text(AUTH_KEY)).toBe(before);
    expect(store.conflicts).toBe(0);
    expect(authPuts(store)).toHaveLength(8);
  });

  it("writes auth only with a conditional put and fails closed when the write fails", async () => {
    const store = await memoryStore();
    expect((await changePassword(changeRequest({ cookie }), allowedEnv, store)).status).toBe(204);
    const puts = store.puts.filter((put) => put.key === AUTH_KEY).slice(1);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.condition).toHaveProperty("etagMatches");
    expect([...store.entries.keys()].sort()).toEqual([AUTH_KEY, THROTTLE_KEY, reauthThrottleKey]);

    const unwritable = await memoryStore(FailingStore);
    const before = unwritable.text(AUTH_KEY);
    unwritable.failAuthPut = true;
    const response = await changePassword(changeRequest({ cookie }), allowedEnv, unwritable);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(unwritable.text(AUTH_KEY)).toBe(before);
  });

  it("reserves one of two concurrent changes and throttles the other", async () => {
    const store = await memoryStore(ThrottleReadBarrierStore);
    const [left, right] = await Promise.all([
      changePassword(changeRequest({ cookie }), allowedEnv, store),
      changePassword(changeRequest({ cookie }), allowedEnv, store),
    ]);
    expect([left.status, right.status].sort()).toEqual([204, 429]);
    const throttled = left.status === 429 ? left : right;
    expect(await throttled.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(Number(throttled.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(store.text(AUTH_KEY)!)).toMatchObject({ session_generation: 2, kdf: { salt: newSalt } });
  });

  it("keeps the derived keys and the salt out of responses and logs, and the derived keys out of storage", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const exposed: string[] = [];
    const stored: string[] = [];
    try {
      const requests: Array<[ChangeOptions, number, Env?]> = [
        [{}, 204],
        [{ body: changeBody({ current_derived_key: wrongDerivedKey }) }, 401],
        [{ cookie: "bp_session=invalid" }, 401],
        [{ origin: "https://evil.test" }, 403],
        [{ headers: { "Content-Length": "1" } }, 400],
        [{ body: changeBody({ kdf: { ...fixedKdf, iterations: 1 } }) }, 422],
        [{ body: changeBody({ kdf: { ...fixedKdf, salt: "AA" } }) }, 400],
        [{}, 503, { ...allowedEnv, PASSWORD_PEPPER: "invalid" }],
        [{}, 429, { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async () => ({ success: false }) } }],
      ];
      for (const [options, status, env] of requests) {
        const store = await memoryStore();
        const response = await changePassword(changeRequest({ cookie, ...options }), env ?? allowedEnv, store);
        expect(response.status).toBe(status);
        exposed.push(JSON.stringify([...response.headers]), await response.text());
        for (const key of store.entries.keys()) stored.push(store.text(key)!);
      }
      for (const spy of spies) exposed.push(JSON.stringify(spy.mock.calls));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    for (const text of exposed) {
      for (const secret of [derivedKey, newDerivedKey, wrongDerivedKey, newSalt]) expect(text).not.toContain(secret);
    }
    for (const text of stored) {
      for (const secret of [derivedKey, newDerivedKey, wrongDerivedKey]) expect(text).not.toContain(secret);
    }
  });
});

async function expectRejectedWithoutChange(cookie: string, cases: Array<[string, ChangeOptions | Request, number, string]>): Promise<void> {
  const before = await authText();
  const throttle = await throttleText();
  for (const [label, input, status, code] of cases) {
    const response = await fetchWorker(input instanceof Request ? input : changeRequest({ cookie, ...input }));
    expect(response.status, label).toBe(status);
    expect(await response.json(), label).toMatchObject({ error: { code } });
    expect(response.headers.get("Set-Cookie"), label).toBeNull();
    expect(await authText(), label).toBe(before);
    expect(await throttleText(), label).toBe(throttle);
  }
}

function fetchWorker(request: Request, env: Env = allowedEnv): Promise<Response> {
  return testWorker.fetch(request, env);
}

function changeBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ current_derived_key: derivedKey, kdf: fixedKdf, derived_key: newDerivedKey, ...overrides });
}

function changeRequest(options: ChangeOptions = {}): Request {
  const body = options.body ?? changeBody();
  const headers = new Headers({ "Content-Type": "application/json", "Content-Length": String(byteLength(body)) });
  const requestOrigin = options.origin === undefined ? origin : options.origin;
  if (requestOrigin !== null) headers.set("Origin", requestOrigin);
  if (options.cookie !== undefined && options.cookie !== null) headers.set("Cookie", options.cookie);
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return new Request(changeUrl, { method: "POST", headers, body });
}

function streamRequest(cookie: string, body: Uint8Array | ReadableStream<Uint8Array>, contentLength?: string): Request {
  const headers = new Headers({ Origin: origin, Cookie: cookie, "Content-Type": "application/json" });
  if (contentLength !== undefined) headers.set("Content-Length", contentLength);
  const stream = body instanceof ReadableStream ? body : new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(body); controller.close(); },
  });
  return new Request(changeUrl, { method: "POST", headers, body: stream });
}

function unreadBody(onPull: () => void): ReadableStream<Uint8Array> {
  let pulls = 0;
  return new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > 1) onPull();
      controller.enqueue(new TextEncoder().encode("{}"));
      if (pulls > 1) controller.close();
    },
  }, { highWaterMark: 0 });
}

function loginRequest(key: string): Request {
  const body = JSON.stringify({ derived_key: key });
  return new Request(`${origin}/api/v1/session`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(byteLength(body)) },
    body,
  });
}

async function sessionCookieFor(generation: number, issuedSecondsAgo = 0): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000) - issuedSecondsAgo;
  return `bp_session=${await createSession(generation, fixtureEnv.SESSION_HMAC_KEY, issuedAt)}`;
}

async function authText(): Promise<string | undefined> {
  return (await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY))?.text();
}

async function throttleText(): Promise<string | undefined> {
  return (await fixtureEnv.POCKET_BUCKET.get(reauthThrottleKey))?.text();
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function authPuts(store: MemoryObjectStore): MemoryObjectStore["puts"] {
  return store.puts.filter((put) => put.key === AUTH_KEY && put.condition !== undefined);
}

function throttlePuts(store: MemoryObjectStore): MemoryObjectStore["puts"] {
  return store.puts.filter((put) => put.key === reauthThrottleKey && put.condition !== undefined);
}

async function memoryStore<T extends MemoryObjectStore = MemoryObjectStore>(Store: new () => T = MemoryObjectStore as new () => T): Promise<T> {
  const store = new Store();
  await store.put(AUTH_KEY, stableJson(authObject));
  await store.put(THROTTLE_KEY, stableJson({ failures: 0, not_before: null, updated_at: new Date().toISOString(), version: 1 }));
  return store;
}

class FailingStore extends MemoryObjectStore {
  failGet = false;
  failAuthPut = false;

  override async get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {},
  ): Promise<StoredObject | null | { preconditionFailed: true }> {
    if (this.failGet) throw new Error("injected get failure");
    return super.get(key, options);
  }

  override async put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {},
  ): Promise<ObjectMetadata | { preconditionFailed: true }> {
    if (this.failAuthPut && key === AUTH_KEY) throw new Error("injected put failure");
    return super.put(key, body, options);
  }
}

class ThrottleReadBarrierStore extends MemoryObjectStore {
  private throttleReads = 0;
  private release: (() => void) | undefined;
  private readonly released = new Promise<void>((resolve) => { this.release = resolve; });

  override async get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {},
  ): Promise<StoredObject | null | { preconditionFailed: true }> {
    const result = await super.get(key, options);
    if (key === reauthThrottleKey && this.throttleReads < 2) {
      this.throttleReads += 1;
      if (this.throttleReads === 2) this.release?.();
      await this.released;
    }
    return result;
  }
}
