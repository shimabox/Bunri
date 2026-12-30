import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeBase64Url } from "../../src/auth/credentials";
import { createSession } from "../../src/auth/session";
import { validThrottle } from "../../src/auth/throttle";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { AUTH_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import { login } from "../../src/routes/auth";
import { changePassword } from "../../src/routes/password-change";
import { rotateUploadToken } from "../../src/routes/security";
import { authorizeSetup } from "../../src/routes/setup";
import type { ObjectCondition, ObjectMetadata, ObjectStore, StoredObject } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, derivedKey, fixtureEnv, reauthThrottleKey, seedAuth, uploadToken } from "../helpers/worker-fixture";

const origin = "https://example.test";
const wrongDerivedKey = encodeBase64Url(new Uint8Array(32));
const newKdf = { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "EBESExQVFhcYGRobHB0eHw", dk_len: 32 };
const newDerivedKey = "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI";
const testWorker = worker as unknown as { fetch(request: Request, env: Env): Promise<Response> };

interface RequestOptions { cookie?: string | null; origin?: string | null; headers?: Record<string, string>; body?: string }

interface ProofRoute {
  name: string;
  path: string;
  success: number;
  handle: (request: Request, env: Env, store: ObjectStore) => Promise<Response>;
  body: (key: string) => string;
}

const rotation: ProofRoute = {
  name: "upload token rotation",
  path: "/api/v1/upload-token/rotate",
  success: 200,
  handle: rotateUploadToken,
  body: (key) => JSON.stringify({ derived_key: key }),
};
const change: ProofRoute = {
  name: "password change",
  path: "/api/v1/password/change",
  success: 204,
  handle: changePassword,
  body: (key) => JSON.stringify({ current_derived_key: key, kdf: newKdf, derived_key: newDerivedKey }),
};
const proofRoutes = [rotation, change];

class ObservedStore extends MemoryObjectStore {
  readonly reads: string[] = [];
  readonly writes: Array<{ key: string; condition: ObjectCondition | undefined; text: string }> = [];
  failingReadKey: string | undefined;
  failingWriteKey: string | undefined;
  private barrierKey: string | undefined;
  private pendingReads = 0;
  private release: (() => void) | undefined;
  private released: Promise<void> = Promise.resolve();

  // Holds the next two reads of the key until both have seen the same stored state.
  synchronizeTwoReads(key: string): void {
    this.barrierKey = key;
    this.pendingReads = 2;
    this.released = new Promise((resolve) => { this.release = resolve; });
  }

  override async get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {},
  ): Promise<StoredObject | null | { preconditionFailed: true }> {
    this.reads.push(key);
    if (key === this.failingReadKey) throw new Error("injected get failure");
    const result = await super.get(key, options);
    if (key === this.barrierKey && this.pendingReads > 0) {
      this.pendingReads -= 1;
      if (this.pendingReads === 0) this.release?.();
      await this.released;
    }
    return result;
  }

  override async put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {},
  ): Promise<ObjectMetadata | { preconditionFailed: true }> {
    this.writes.push({ key, condition: options.onlyIf, text: String(body) });
    if (key === this.failingWriteKey) throw new Error("injected put failure");
    return super.put(key, body, options);
  }

  writesTo(key: string): ObservedStore["writes"] {
    return this.writes.filter((write) => write.key === key);
  }
}

describe("password proof lanes", () => {
  let cookie: string;

  beforeEach(async () => {
    await seedAuth();
    cookie = await sessionCookieFor(1);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it.each(proofRoutes)("completes a $name with a valid cookie while login is waiting", async (route) => {
    const waiting = throttleState({ failures: 7, waitSeconds: 60 });
    await fixtureEnv.POCKET_BUCKET.put(THROTTLE_KEY, waiting);

    const response = await testWorker.fetch(proofRequest(route, derivedKey, { cookie }), limiterEnv());
    expect(response.status).toBe(route.success);

    const throttledLogin = await testWorker.fetch(loginRequest(derivedKey), limiterEnv());
    expect(throttledLogin.status).toBe(429);
    expect(await throttledLogin.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(await storedText(THROTTLE_KEY)).toBe(waiting);
    expect(JSON.parse((await storedText(reauthThrottleKey))!)).toMatchObject({ failures: 0, not_before: null });
  });

  it("asks the rate limiter with one key for login and setup and another key for proofs behind a cookie", async () => {
    const keys: string[] = [];
    const env = limiterEnv(keys, (key) => key !== "api-v1-session");
    for (const route of proofRoutes) {
      const response = await testWorker.fetch(proofRequest(route, derivedKey, { cookie }), env);
      expect(response.status, route.name).toBe(route.success);
    }
    expect(keys).toEqual(["api-v1-reauth", "api-v1-reauth"]);

    keys.length = 0;
    const limitedLogin = await testWorker.fetch(loginRequest(derivedKey), env);
    await fixtureEnv.POCKET_BUCKET.delete(AUTH_KEY);
    const limitedSetup = await testWorker.fetch(setupRequest(), env);
    for (const response of [limitedLogin, limitedSetup]) {
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    }
    expect(keys).toEqual(["api-v1-session", "api-v1-session"]);
  });

  it.each(proofRoutes)("creates the missing re-authentication state by reserving the first $name", async (route) => {
    const store = await storeWithoutReauthState();
    const startedAt = Date.now();
    const response = await route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), store);
    expect(response.status).toBe(route.success);

    const writes = store.writesTo(reauthThrottleKey);
    expect(writes).toHaveLength(2);
    const [reserved, committed] = writes.map((write) => JSON.parse(write.text));
    expect(writes[0]!.condition).toEqual({ doesNotExist: true });
    expect(validThrottle(reserved)).toBe(true);
    expect(reserved.failures).toBe(0);
    expect(Date.parse(reserved.not_before)).toBeGreaterThanOrEqual(startedAt + 1000);
    expect(writes[1]!.condition).toHaveProperty("etagMatches");
    expect(validThrottle(committed)).toBe(true);
    expect(committed).toMatchObject({ version: 1, failures: 0, not_before: null });
    expect(store.text(reauthThrottleKey)).toBe(writes[1]!.text);
    expect(store.writesTo(THROTTLE_KEY)).toEqual([]);
  });

  it("creates the missing re-authentication state in the bucket and keeps using it", async () => {
    expect(await storedText(reauthThrottleKey)).toBeUndefined();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await testWorker.fetch(proofRequest(rotation, derivedKey, { cookie }), limiterEnv());
      expect(response.status).toBe(200);
      const state = JSON.parse((await storedText(reauthThrottleKey))!);
      expect(validThrottle(state)).toBe(true);
      expect(state).toMatchObject({ failures: 0, not_before: null });
    }
  });

  it.each(proofRoutes)("records a failed first $name in the state it creates", async (route) => {
    const store = await storeWithoutReauthState();
    const response = await route.handle(proofRequest(route, wrongDerivedKey, { cookie }), limiterEnv(), store);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    const state = JSON.parse(store.text(reauthThrottleKey)!);
    expect(state.failures).toBe(1);
    expect(state.not_before).not.toBeNull();
  });

  it.each(proofRoutes)("compares once when two first $name requests race to create the state", async (route) => {
    const store = await storeWithoutReauthState(throttleState({ failures: 7, waitSeconds: 45 }));
    store.synchronizeTwoReads(reauthThrottleKey);
    const comparisons = countComparisons(derivedKey);
    const responses = await Promise.all([1, 2].map(() => route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), store)));
    expect(responses.map((response) => response.status).sort()).toEqual([route.success, 429]);
    const throttled = responses.find((response) => response.status === 429)!;
    expect(await throttled.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(throttled.headers.get("Retry-After")).toBe("1");
    expect(comparisons()).toBe(1);
    // One read by each request before reserving, and one more by the loser to learn the wait it answers with.
    expect(store.reads.filter((key) => key === reauthThrottleKey)).toHaveLength(3);
    expect(store.reads).not.toContain(THROTTLE_KEY);
  });

  it.each(proofRoutes)("answers the loser of a $name reservation with the wait of its own lane", async (route) => {
    const store = await storeWithoutReauthState(throttleState({ failures: 7, waitSeconds: 45 }));
    await store.put(reauthThrottleKey, throttleState({ failures: 4 }));
    store.synchronizeTwoReads(reauthThrottleKey);
    const comparisons = countComparisons(wrongDerivedKey);
    const responses = await Promise.all([1, 2].map(() => route.handle(proofRequest(route, wrongDerivedKey, { cookie }), limiterEnv(), store)));
    expect(responses.map((response) => response.status).sort()).toEqual([401, 429]);
    const retryAfter = Number(responses.find((response) => response.status === 429)!.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(1);
    expect(retryAfter).toBeLessThanOrEqual(16);
    expect(comparisons()).toBe(1);
  });

  it.each(proofRoutes)("answers a waiting $name with the wait of its own lane without comparing", async (route) => {
    const store = await storeWithoutReauthState(throttleState({ failures: 7, waitSeconds: 60 }));
    const waiting = throttleState({ failures: 5, waitSeconds: 30 });
    await store.put(reauthThrottleKey, waiting);
    store.writes.length = 0;
    const comparisons = countComparisons(derivedKey);
    const response = await route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), store);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(Number(response.headers.get("Retry-After"))).toBeLessThanOrEqual(30);
    expect(comparisons()).toBe(0);
    expect(store.writes).toEqual([]);
    expect(store.text(reauthThrottleKey)).toBe(waiting);
  });

  it.each(proofRoutes)("never touches the re-authentication lane for an unauthenticated or cross-origin $name", async (route) => {
    const rejected: Array<[string, RequestOptions, number]> = [
      ["no cookie", {}, 401],
      ["upload token instead of a cookie", { headers: { Authorization: `Bearer ${uploadToken}` } }, 401],
      ["malformed cookie", { cookie: "bp_session=invalid" }, 401],
      ["cookie of another generation", { cookie: await sessionCookieFor(2) }, 401],
      ["expired cookie", { cookie: await sessionCookieFor(1, 2_592_001) }, 401],
      ["no Origin", { cookie, origin: null }, 403],
      ["another Origin", { cookie, origin: "https://other.example" }, 403],
    ];
    for (const [label, options, status] of rejected) {
      const store = await storeWithoutReauthState();
      const keys: string[] = [];
      const response = await route.handle(proofRequest(route, derivedKey, options), limiterEnv(keys), store);
      expect(response.status, label).toBe(status);
      expect(store.reads, label).not.toContain(reauthThrottleKey);
      expect(store.writes, label).toEqual([]);
      expect(keys, label).toEqual([]);
    }
  });

  it("never touches the re-authentication lane for login", async () => {
    for (const [key, status] of [[wrongDerivedKey, 401], [derivedKey, 204]] as const) {
      const store = await storeWithoutReauthState();
      const keys: string[] = [];
      expect((await login(loginRequest(key), limiterEnv(keys), store)).status).toBe(status);
      expect(store.reads).not.toContain(reauthThrottleKey);
      expect(store.writesTo(reauthThrottleKey)).toEqual([]);
      expect(keys).toEqual(["api-v1-session"]);
    }
  });

  it("never touches the re-authentication lane for setup authorization", async () => {
    const store = new ObservedStore();
    const keys: string[] = [];
    expect((await authorizeSetup(setupRequest(), limiterEnv(keys), store)).status).toBe(401);
    expect(store.reads).not.toContain(reauthThrottleKey);
    expect(store.writesTo(reauthThrottleKey)).toEqual([]);
    expect(keys).toEqual(["api-v1-session"]);
  });

  it.each(proofRoutes)("does not create the state for a malformed $name request", async (route) => {
    const malformed: Array<[string, RequestOptions, number]> = [
      ["not JSON", { body: "{" }, 400],
      ["not an object", { body: "[]" }, 400],
      ["missing keys", { body: "{}" }, 400],
      ["extra key", { body: JSON.stringify({ ...JSON.parse(route.body(derivedKey)), extra: true }) }, 400],
      ["short derived key", { body: route.body("AA") }, 400],
      ["other content type", { headers: { "Content-Type": "text/plain" } }, 415],
      ["declared length over the limit", { headers: { "Content-Length": "4097" } }, 413],
    ];
    for (const [label, options, status] of malformed) {
      const store = await storeWithoutReauthState();
      const response = await route.handle(proofRequest(route, derivedKey, { cookie, ...options }), limiterEnv(), store);
      expect(response.status, label).toBe(status);
      expect(store.writes, label).toEqual([]);
      expect(store.entries.has(reauthThrottleKey), label).toBe(false);
    }
  });

  it.each(proofRoutes)("fails a $name closed when the re-authentication state is invalid", async (route) => {
    const valid = { failures: 0, not_before: null, updated_at: new Date().toISOString(), version: 1 };
    const invalidStates = [
      "",
      "not json",
      "null",
      "{}",
      stableJson({ ...valid, failures: -1 }),
      stableJson({ ...valid, not_before: "soon" }),
      stableJson({ ...valid, version: 0 }),
    ];
    const comparisons = countComparisons(derivedKey);
    for (const invalid of invalidStates) {
      const store = await storeWithoutReauthState();
      await store.put(reauthThrottleKey, invalid);
      store.writes.length = 0;
      await expectStorageUnavailable(await route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), store));
      expect(store.text(reauthThrottleKey)).toBe(invalid);
      expect(store.writes).toEqual([]);
    }
    expect(comparisons()).toBe(0);
  });

  it.each(proofRoutes)("fails a $name closed when the re-authentication state cannot be read or created", async (route) => {
    const comparisons = countComparisons(derivedKey);
    const unreadable = await storeWithoutReauthState();
    unreadable.failingReadKey = reauthThrottleKey;
    await expectStorageUnavailable(await route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), unreadable));
    expect(unreadable.writes).toEqual([]);

    const unwritable = await storeWithoutReauthState();
    unwritable.failingWriteKey = reauthThrottleKey;
    await expectStorageUnavailable(await route.handle(proofRequest(route, derivedKey, { cookie }), limiterEnv(), unwritable));
    expect(unwritable.writes.map((write) => write.key)).toEqual([reauthThrottleKey]);
    expect(unwritable.entries.has(reauthThrottleKey)).toBe(false);
    expect(comparisons()).toBe(0);
  });
});

function limiterEnv(keys: string[] = [], allow: (key: string) => boolean = () => true): Env {
  return { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success: allow(key) }; } } };
}

// The state left by an installation that has never counted a proof behind a cookie.
async function storeWithoutReauthState(loginState = throttleState({ failures: 0 })): Promise<ObservedStore> {
  const store = new ObservedStore();
  await store.put(AUTH_KEY, stableJson(authObject));
  await store.put(THROTTLE_KEY, loginState);
  store.writes.length = 0;
  return store;
}

function throttleState({ failures, waitSeconds }: { failures: number; waitSeconds?: number }): string {
  const now = Date.now();
  return stableJson({
    failures,
    not_before: waitSeconds === undefined ? null : new Date(now + waitSeconds * 1000).toISOString(),
    updated_at: new Date(now).toISOString(),
    version: 1,
  });
}

// Counts the MAC computations over the given derived key, that is, how often it was compared with the stored password.
function countComparisons(key: string): () => number {
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  let count = 0;
  vi.spyOn(crypto.subtle, "sign").mockImplementation((algorithm, cryptoKey, data) => {
    if (encodeBase64Url(data as Uint8Array) === key) count += 1;
    return sign(algorithm, cryptoKey, data);
  });
  return () => count;
}

async function expectStorageUnavailable(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
}

function proofRequest(route: ProofRoute, key: string, options: RequestOptions): Request {
  return jsonRequest(route.path, options.body ?? route.body(key), options);
}

function loginRequest(key: string): Request {
  return jsonRequest("/api/v1/session", JSON.stringify({ derived_key: key }));
}

function setupRequest(): Request {
  return jsonRequest("/api/v1/setup/authorize", JSON.stringify({ setup_token: encodeBase64Url(new Uint8Array(32).fill(255)) }));
}

function jsonRequest(path: string, body: string, options: RequestOptions = {}): Request {
  const headers = new Headers({ "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length) });
  if (options.origin !== null) headers.set("Origin", options.origin ?? origin);
  if (options.cookie) headers.set("Cookie", options.cookie);
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return new Request(`${origin}${path}`, { method: "POST", headers, body });
}

async function sessionCookieFor(generation: number, issuedSecondsAgo = 0): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000) - issuedSecondsAgo;
  return `bp_session=${await createSession(generation, fixtureEnv.SESSION_HMAC_KEY, issuedAt)}`;
}

async function storedText(key: string): Promise<string | undefined> {
  return (await fixtureEnv.POCKET_BUCKET.get(key))?.text();
}
