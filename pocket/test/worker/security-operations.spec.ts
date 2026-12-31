import { exports as workerExports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig } from "../../src/auth/auth-config";
import { decodeBase64Url, encodeBase64Url, sha256Utf8 } from "../../src/auth/credentials";
import { concludePasswordProof, LOGIN_LANE } from "../../src/auth/password-proof";
import { createSession } from "../../src/auth/session";
import { readThrottle } from "../../src/auth/throttle";
import type { Env } from "../../src/env";
import workerModule from "../../src/index";
import { AUTH_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import { logoutAllSessions, rotateUploadToken } from "../../src/routes/security";
import type { ObjectCondition, StoredObject } from "../../src/storage/object-store";
import { authObject, derivedKey, fixtureEnv, loginCookie, reauthThrottleKey, seedAuth, uploadToken } from "../helpers/worker-fixture";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import libraryDocument from "../../fixtures/protocol-v1/valid/library-v1.json";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
// Called directly instead of through the exports, so that spies on the globals also apply to the routes.
const sameIsolateWorker = workerModule as unknown as { fetch(request: Request, env: Env): Promise<Response> };
const origin = "https://example.test";
const wrongDerivedKey = encodeBase64Url(new Uint8Array(32).fill(9));
const allowedEnv = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) } };

describe("security operations", () => {
  beforeEach(seedAuth);
  afterEach(() => { vi.restoreAllMocks(); });

  it("invalidates every existing cookie, clears the requester cookie, and permits a new login", async () => {
    const first = await loginCookie(worker);
    const second = await loginCookie(worker);
    const response = await worker.fetch(new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: first } }));
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    for (const cookie of [first, second]) {
      const rejected = await worker.fetch(new Request(`${origin}/api/v1/session`, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } }));
      expect(rejected.status).toBe(401);
    }
    const fresh = await loginCookie(worker);
    expect(await worker.fetch(new Request(`${origin}/api/v1/session`, { method: "DELETE", headers: { Origin: origin, Cookie: fresh } }))).toMatchObject({ status: 204 });
  });

  it("clears the cookie only for success and an invalid requester cookie", async () => {
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const originFailure = await worker.fetch(new Request(`${origin}/api/v1/sessions`, {
      method: "DELETE",
      headers: { Origin: "https://other.example", Cookie: cookie },
    }));
    expect(originFailure.status).toBe(403);
    expect(originFailure.headers.get("Set-Cookie")).toBeNull();

    const unauthenticated = await worker.fetch(new Request(`${origin}/api/v1/sessions`, {
      method: "DELETE",
      headers: { Origin: origin, Cookie: "bp_session=invalid" },
    }));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("requires cookie, same-origin Origin, and the password proof for token rotation", async () => {
    const cookie = await loginCookie(worker);
    expect((await rotateRequest(undefined, origin, derivedKey)).status).toBe(401);
    expect((await rotateRequest(cookie, undefined, derivedKey)).status).toBe(403);
    const wrong = await rotateRequest(cookie, origin, encodeBase64Url(new Uint8Array(32)));
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
  });

  it("applies the shared bounded JSON contract to token rotation", async () => {
    const cookie = await loginCookie(worker);
    const cases = [
      [new Request(`${origin}/api/v1/upload-token/rotate`, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "text/plain", "Content-Length": "2" }, body: "{}" }), 415, "UNSUPPORTED_MEDIA_TYPE"],
      [new Request(`${origin}/api/v1/upload-token/rotate`, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" }, body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } }) }), 411, "LENGTH_REQUIRED"],
      [new Request(`${origin}/api/v1/upload-token/rotate`, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", "Content-Length": "4097" }, body: "{}" }), 413, "PAYLOAD_TOO_LARGE"],
    ] as const;
    for (const [request, status, code] of cases) {
      const response = await worker.fetch(request);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
  });

  it("holds back rotation and password change after a failed rotation, but not login", async () => {
    const cookie = await loginCookie(worker);
    // Six earlier failures on both sides make the next failure wait for 60 seconds, far longer than this test runs.
    const sixFailures = stableJson({ failures: 6, not_before: null, updated_at: new Date().toISOString(), version: 1 });
    for (const key of [THROTTLE_KEY, reauthThrottleKey]) await fixtureEnv.POCKET_BUCKET.put(key, sixFailures);
    expect((await rotateRequest(cookie, origin, encodeBase64Url(new Uint8Array(32)))).status).toBe(401);

    const login = await jsonRequest("/api/v1/session", { derived_key: derivedKey });
    expect(login.status).toBe(204);
    const waiting = await fixtureEnv.POCKET_BUCKET.get(reauthThrottleKey);
    expect(Date.parse(JSON.parse(await waiting!.text()).not_before)).toBeGreaterThan(Date.now());

    const rotation = await rotateRequest(cookie, origin, derivedKey);
    const change = await jsonRequest("/api/v1/password/change", { current_derived_key: derivedKey, kdf: authObject.kdf, derived_key: derivedKey }, cookie);
    for (const response of [rotation, change]) {
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
      expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    }
  });

  it("rotates the verifier, preserves unrelated fields, and exposes the token only in the success response", async () => {
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson({ ...authObject, future_field: { value: 7 } }));
    await fixtureEnv.POCKET_BUCKET.delete("library.json");
    const cookie = await loginCookie(worker);
    const response = await rotateRequest(cookie, origin, derivedKey);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const result = await response.json() as { schema_version: number; upload_token: string };
    expect(result.schema_version).toBe(1);
    expect(result.upload_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY);
    const auth = JSON.parse(await stored!.text());
    expect(auth).toMatchObject({ future_field: { value: 7 }, session_generation: 1, password_mac: authObject.password_mac });
    expect(auth.upload_token_hash.digest).toBe(encodeBase64Url(await sha256Utf8(result.upload_token)));
    expect(JSON.stringify(auth)).not.toContain(result.upload_token);
    expect((await uploadAuth(uploadToken)).status).toBe(401);
    expect((await uploadAuth(result.upload_token)).status).toBe(200);
    expect((await uploadLibrary(uploadToken)).status).toBe(401);
    expect((await uploadLibrary(result.upload_token)).status).toBe(201);
    expect((await deleteAuth(uploadToken)).status).toBe(401);
    expect((await deleteAuth(result.upload_token)).status).toBe(204);
  });

  it("treats a lost logout response as completed when a later authenticated request is rejected", async () => {
    const cookie = await loginCookie(worker);
    await worker.fetch(new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } }));
    const probe = await worker.fetch(new Request(`${origin}/api/v1/library`, { headers: { Cookie: cookie } }));
    expect(probe.status).toBe(401);
    expect(probe.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("reserves one concurrent rotation and permits another after the successful reset", async () => {
    const store = await memoryStore(ThrottleReadBarrierStore);
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const [left, right] = await Promise.all([
      rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store),
      rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store),
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 429]);
    const throttled = left.status === 429 ? left : right;
    expect(await throttled.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(Number(throttled.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    const retried = await rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store);
    expect(retried.status).toBe(200);
  });

  it("uses the documented methods and Allow headers", async () => {
    const sessions = await worker.fetch(new Request(`${origin}/api/v1/sessions`, { method: "POST" }));
    expect(sessions.status).toBe(405);
    expect(sessions.headers.get("Allow")).toBe("DELETE");
    const rotate = await worker.fetch(new Request(`${origin}/api/v1/upload-token/rotate`, { method: "DELETE" }));
    expect(rotate.status).toBe(405);
    expect(rotate.headers.get("Allow")).toBe("POST");
  });

  it("fails closed without changing a maximum session generation", async () => {
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson({ ...authObject, session_generation: Number.MAX_SAFE_INTEGER }));
    const cookie = await loginCookie(worker);
    const response = await worker.fetch(new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    const stored = await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY);
    expect(JSON.parse(await stored!.text()).session_generation).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("preserves the requester cookie when CAS retries are exhausted", async () => {
    const store = await memoryStore();
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    store.conflictKey = AUTH_KEY;
    store.conflicts = 8;
    const response = await logoutAllSessions(new Request(`${origin}/api/v1/sessions`, {
      method: "DELETE",
      headers: { Origin: origin, Cookie: cookie },
    }), fixtureEnv, store);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it.each([
    ["session generation", { session_generation: 2 }, "UNAUTHENTICATED"],
    ["password", { password_mac: { ...authObject.password_mac, digest: encodeBase64Url(new Uint8Array(32).fill(9)) } }, "INVALID_CREDENTIALS"],
  ])("never writes a rotation when the %s changes between the proof and the first read for the write", async (_name, competingFields, code) => {
    const store = await memoryStore(AuthReplacedAfterProofStore);
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const competing = stableJson({ ...authObject, ...competingFields });
    store.replacement = competing;
    const response = await rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store);
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code } });
    expect(body).not.toContain("upload_token");
    if (code === "UNAUTHENTICATED") expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    else expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(conditionalAuthPuts(store)).toEqual([]);
    expect(store.text(AUTH_KEY)).toBe(competing);
  });

  it.each(["generating", "encoding"])("zeroes the proven MAC when %s the new token fails", async (step) => {
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    let mac: Uint8Array | undefined;
    vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, key, data) => {
      const signature = await sign(algorithm, key, data);
      // The route works on this same buffer, so its final content is visible here.
      if (encodeBase64Url(data as Uint8Array) === derivedKey) mac = new Uint8Array(signature);
      return signature;
    });
    let macAtFailure: string | undefined;
    const fail = (): never => {
      macAtFailure = mac?.join();
      throw new Error("injected token failure");
    };
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      if (step === "generating") return fail();
      vi.spyOn(globalThis, "btoa").mockImplementationOnce(fail);
      return array;
    });

    const response = await sameIsolateWorker.fetch(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv);
    vi.restoreAllMocks();
    expect(macAtFailure).toBe(decodeBase64Url(authObject.password_mac.digest, 32).join());
    expect(mac).toEqual(new Uint8Array(32));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    const stored = await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY);
    expect(await stored!.text()).toBe(stableJson(authObject));
  });

  it.each([
    ["a successful login", "/api/v1/session", derivedKey, 204],
    ["a rejected login", "/api/v1/session", wrongDerivedKey, 401],
    ["a successful rotation", "/api/v1/upload-token/rotate", derivedKey, 200],
    ["a rejected rotation", "/api/v1/upload-token/rotate", wrongDerivedKey, 401],
  ])("zeroes the derived key after %s", async (_name, path, key, status) => {
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const signing = observeSigning(key);

    const response = await sameIsolateWorker.fetch(proofRequest(path, cookie, key), allowedEnv);
    vi.restoreAllMocks();
    expect(signing.derivedKey).toEqual(new Uint8Array(32));
    expect(response.status).toBe(status);
    if (status === 401) expect(await response.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
  });

  it("zeroes the MAC, but not the caller's derived key, when the comparison with the stored MAC fails", async () => {
    const store = await memoryStore();
    const throttle = await readThrottle(store, LOGIN_LANE.throttleKey);
    const auth = { ...authObject, password_mac: { ...authObject.password_mac, digest: "malformed" } } as AuthConfig;
    const derived = decodeBase64Url(derivedKey, 32);
    const signing = observeSigning(derivedKey);

    const result = await concludePasswordProof(allowedEnv, store, auth, derived, { lane: LOGIN_LANE, throttle });
    vi.restoreAllMocks();
    expect(signing.macWhenSigned).toBe(authObject.password_mac.digest);
    expect(signing.mac).toEqual(new Uint8Array(32));
    expect(encodeBase64Url(derived)).toBe(derivedKey);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(503);
    expect(await (result as Response).json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
  });

  it("re-checks the session against the snapshot a rotation writes to", async () => {
    const store = await memoryStore();
    const staleEtag = (await store.head(AUTH_KEY))!.etag;
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const competing = stableJson({ ...authObject, session_generation: 2, future_field: "kept" });
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => { await store.put(AUTH_KEY, competing); };
    const response = await rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store);
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect(body).not.toContain("upload_token");
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(conditionalAuthPuts(store)).toEqual([{ etagMatches: staleEtag }]);
    expect(store.text(AUTH_KEY)).toBe(competing);
  });

  it("re-checks the proven password against the snapshot a rotation writes to without another throttle attempt", async () => {
    const store = await memoryStore();
    const staleEtag = (await store.head(AUTH_KEY))!.etag;
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const competing = stableJson({
      ...authObject,
      kdf: { ...authObject.kdf, salt: encodeBase64Url(new Uint8Array(16).fill(7)) },
      password_mac: { ...authObject.password_mac, digest: encodeBase64Url(new Uint8Array(32).fill(9)) },
    });
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => { await store.put(AUTH_KEY, competing); };
    const response = await rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store);
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    expect(body).not.toContain("upload_token");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(conditionalAuthPuts(store)).toEqual([{ etagMatches: staleEtag }]);
    expect(store.text(AUTH_KEY)).toBe(competing);
    expect(JSON.parse(store.text(reauthThrottleKey)!)).toMatchObject({ failures: 0, not_before: null });
    expect(store.puts.filter((put) => put.key === reauthThrottleKey && put.condition !== undefined)).toHaveLength(2);
  });

  it.each([
    ["an unrelated field", { future_field: "kept" }],
    ["another token hash", { future_field: "kept", upload_token_hash: { algorithm: "SHA-256", digest: encodeBase64Url(new Uint8Array(32).fill(5)) } }],
  ])("retries a rotation that conflicts with a change to %s", async (_name, competingFields) => {
    const store = await memoryStore();
    const staleEtag = (await store.head(AUTH_KEY))!.etag;
    let competingEtag: string | undefined;
    const cookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => {
      await store.put(AUTH_KEY, stableJson({ ...authObject, ...competingFields }));
      competingEtag = (await store.head(AUTH_KEY))!.etag;
    };
    const response = await rotateUploadToken(proofRequest("/api/v1/upload-token/rotate", cookie), allowedEnv, store);
    expect(response.status).toBe(200);
    expect(competingEtag).not.toBe(staleEtag);
    expect(conditionalAuthPuts(store)).toEqual([{ etagMatches: staleEtag }, { etagMatches: competingEtag }]);
    const { upload_token: token } = await response.json() as { upload_token: string };
    expect(JSON.parse(store.text(AUTH_KEY)!)).toEqual({
      ...authObject,
      future_field: "kept",
      upload_token_hash: { algorithm: "SHA-256", digest: encodeBase64Url(await sha256Utf8(token)) },
    });
  });

  it("re-evaluates CAS conflicts without losing token updates or double-incrementing generation", async () => {
    const logoutStore = await memoryStore();
    const logoutCookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    logoutStore.conflictKey = AUTH_KEY;
    logoutStore.conflicts = 1;
    logoutStore.onConflict = async () => {
      const current = JSON.parse(logoutStore.text(AUTH_KEY)!);
      await logoutStore.put(AUTH_KEY, stableJson({ ...current, session_generation: 2 }));
    };
    const logoutResponse = await logoutAllSessions(new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: logoutCookie } }), fixtureEnv, logoutStore);
    expect(logoutResponse.status).toBe(204);
    expect(logoutResponse.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(JSON.parse(logoutStore.text(AUTH_KEY)!).session_generation).toBe(2);

    const mixedStore = await memoryStore();
    const mixedCookie = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    const competingDigest = encodeBase64Url(await sha256Utf8("competing-token"));
    mixedStore.conflictKey = AUTH_KEY;
    mixedStore.conflicts = 1;
    mixedStore.onConflict = async () => {
      const current = JSON.parse(mixedStore.text(AUTH_KEY)!);
      await mixedStore.put(AUTH_KEY, stableJson({ ...current, upload_token_hash: { algorithm: "SHA-256", digest: competingDigest } }));
    };
    const mixedResponse = await logoutAllSessions(new Request(`${origin}/api/v1/sessions`, { method: "DELETE", headers: { Origin: origin, Cookie: mixedCookie } }), fixtureEnv, mixedStore);
    expect(mixedResponse.status).toBe(204);
    expect(JSON.parse(mixedStore.text(AUTH_KEY)!)).toMatchObject({ session_generation: 2, upload_token_hash: { digest: competingDigest } });
  });
});

async function rotateRequest(cookie: string | undefined, requestOrigin: string | undefined, key: string): Promise<Response> {
  const body = JSON.stringify({ derived_key: key });
  const headers = new Headers({ "Content-Type": "application/json", "Content-Length": String(body.length) });
  if (cookie !== undefined) headers.set("Cookie", cookie);
  if (requestOrigin !== undefined) headers.set("Origin", requestOrigin);
  return worker.fetch(new Request(`${origin}/api/v1/upload-token/rotate`, { method: "POST", headers, body }));
}

async function jsonRequest(path: string, value: unknown, cookie?: string): Promise<Response> {
  const body = JSON.stringify(value);
  const headers = new Headers({ Origin: origin, "Content-Type": "application/json", "Content-Length": String(body.length) });
  if (cookie !== undefined) headers.set("Cookie", cookie);
  return worker.fetch(new Request(`${origin}${path}`, { method: "POST", headers, body }));
}

// Keeps the buffers that hold the given derived key and its MAC. The code under test works on these same buffers,
// so their final content is visible to the test.
function observeSigning(key: string): { derivedKey?: Uint8Array; mac?: Uint8Array; macWhenSigned?: string } {
  const observed: { derivedKey?: Uint8Array; mac?: Uint8Array; macWhenSigned?: string } = {};
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, cryptoKey, data) => {
    const matches = encodeBase64Url(data as Uint8Array) === key;
    if (matches) observed.derivedKey = data as Uint8Array;
    const signature = await sign(algorithm, cryptoKey, data);
    if (matches) {
      observed.mac = new Uint8Array(signature);
      observed.macWhenSigned = encodeBase64Url(signature);
    }
    return signature;
  });
  return observed;
}

function proofRequest(path: string, cookie: string, key = derivedKey): Request {
  const body = JSON.stringify({ derived_key: key });
  return new Request(`${origin}${path}`, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", "Content-Length": String(body.length) }, body });
}

async function uploadAuth(token: string): Promise<Response> {
  return worker.fetch(new Request(`${origin}/api/v1/upload/capabilities`, { headers: { Authorization: `Bearer ${token}` } }));
}

async function deleteAuth(token: string): Promise<Response> {
  return worker.fetch(new Request(`${origin}/api/v1/tracks/ffffffffffff`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  }));
}

async function uploadLibrary(token: string): Promise<Response> {
  const body = JSON.stringify(libraryDocument);
  return worker.fetch(new Request(`${origin}/api/v1/upload/library`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
      "If-None-Match": "*",
    },
    body,
  }));
}

async function memoryStore<T extends MemoryObjectStore = MemoryObjectStore>(Store: new () => T = MemoryObjectStore as new () => T): Promise<T> {
  const store = new Store();
  await store.put(AUTH_KEY, stableJson(authObject));
  for (const key of [THROTTLE_KEY, reauthThrottleKey]) {
    await store.put(key, stableJson({ failures: 0, not_before: null, updated_at: new Date().toISOString(), version: 1 }));
  }
  return store;
}

function conditionalAuthPuts(store: MemoryObjectStore): Array<ObjectCondition | undefined> {
  return store.puts.filter((put) => put.key === AUTH_KEY && put.condition !== undefined).map((put) => put.condition);
}

// Replaces the auth document as soon as the proof is committed, before anything reads it again.
class AuthReplacedAfterProofStore extends MemoryObjectStore {
  replacement: string | undefined;
  private proofWrites = 0;

  override async put(...args: Parameters<MemoryObjectStore["put"]>): ReturnType<MemoryObjectStore["put"]> {
    const result = await super.put(...args);
    const [key, , options] = args;
    if (key === reauthThrottleKey && options?.onlyIf !== undefined) {
      this.proofWrites += 1;
      // The first conditional write reserves the attempt and the second commits its outcome.
      if (this.proofWrites === 2) await super.put(AUTH_KEY, this.replacement!);
    }
    return result;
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
