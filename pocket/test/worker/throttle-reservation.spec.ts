import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { encodeBase64Url } from "../../src/auth/credentials";
import { readThrottle, reserveAttempt } from "../../src/auth/throttle";
import { AUTH_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import { login } from "../../src/routes/auth";
import { authorizeSetup } from "../../src/routes/setup";
import type { ObjectCondition, ObjectMetadata, StoredObject } from "../../src/storage/object-store";
import { isPreconditionFailure } from "../../src/storage/object-store";
import { authObject, derivedKey, fixtureEnv } from "../helpers/worker-fixture";
import { MemoryObjectStore } from "../helpers/memory-object-store";

const origin = "https://example.test";
const wrongDerivedKey = encodeBase64Url(new Uint8Array(32));
const wrongSetupToken = encodeBase64Url(new Uint8Array(32).fill(255));

class ObservedThrottleStore extends MemoryObjectStore {
  throttlePutCalls = 0;
  successfulThrottlePuts = 0;
  reservationConflicts = 0;
  private readBarrierTarget = 0;
  private barrierReads = 0;
  private releaseReads: (() => void) | undefined;
  private readsReleased: Promise<void> = Promise.resolve();
  private holdReservation = false;
  private reservationObservedResolve: (() => void) | undefined;
  private releaseReservationResolve: (() => void) | undefined;
  private reservationObserved: Promise<void> = Promise.resolve();
  private releaseReservation: Promise<void> = Promise.resolve();

  synchronizeThrottleReads(target: number): void {
    this.readBarrierTarget = target;
    this.barrierReads = 0;
    this.readsReleased = new Promise((resolve) => { this.releaseReads = resolve; });
  }

  holdFirstReservation(): void {
    this.holdReservation = true;
    this.reservationObserved = new Promise((resolve) => { this.reservationObservedResolve = resolve; });
    this.releaseReservation = new Promise((resolve) => { this.releaseReservationResolve = resolve; });
  }

  async waitForReservation(): Promise<void> {
    await this.reservationObserved;
  }

  releaseHeldReservation(): void {
    this.releaseReservationResolve?.();
  }

  resetObservations(): void {
    this.throttlePutCalls = 0;
    this.successfulThrottlePuts = 0;
    this.reservationConflicts = 0;
  }

  override async get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {},
  ): Promise<StoredObject | null | { preconditionFailed: true }> {
    const result = await super.get(key, options);
    if (key === THROTTLE_KEY && this.barrierReads < this.readBarrierTarget) {
      this.barrierReads += 1;
      if (this.barrierReads === this.readBarrierTarget) this.releaseReads?.();
      await this.readsReleased;
    }
    return result;
  }

  override async put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options: {
      contentType?: string;
      customMetadata?: Record<string, string>;
      sha256?: Uint8Array;
      onlyIf?: ObjectCondition;
    } = {},
  ): Promise<ObjectMetadata | { preconditionFailed: true }> {
    const observed = key === THROTTLE_KEY;
    const conditional = options.onlyIf !== undefined && "etagMatches" in options.onlyIf;
    if (observed) this.throttlePutCalls += 1;
    const result = await super.put(key, body, options);
    if (observed) {
      if (isPreconditionFailure(result)) this.reservationConflicts += 1;
      else {
        this.successfulThrottlePuts += 1;
        if (this.holdReservation && conditional) {
          this.holdReservation = false;
          this.reservationObservedResolve?.();
          await this.releaseReservation;
        }
      }
    }
    return result;
  }
}

describe("login throttle attempt reservation", () => {
  it.each([
    ["allows", async () => ({ success: true })],
    ["throws", async () => { throw new Error("rate limiter unavailable"); }],
  ])("permits one comparison when the rate limiter %s", async (_name, limit) => {
    const store = await seededLoginStore();
    store.synchronizeThrottleReads(20);
    const sign = vi.spyOn(crypto.subtle, "sign");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const env = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit } } satisfies Env;

    const responses = await Promise.all(Array.from({ length: 20 }, () => login(loginRequest(wrongDerivedKey), env, store)));

    expect(responses.filter((response) => response.status === 401)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(19);
    await expectCodes(responses.filter((response) => response.status === 401), "INVALID_CREDENTIALS");
    await expectThrottled(responses.filter((response) => response.status === 429));
    expect(store.throttlePutCalls).toBe(21);
    expect(store.successfulThrottlePuts).toBe(2);
    expect(store.reservationConflicts).toBe(19);
    expect(sign).toHaveBeenCalledTimes(1);
    sign.mockRestore();
    warn.mockRestore();
  });

  it("lets a correct winning request reset state only after competing requests finish", async () => {
    const store = await seededLoginStore();
    store.holdFirstReservation();
    const sign = vi.spyOn(crypto.subtle, "sign");

    const winnerPromise = login(loginRequest(derivedKey), allowedEnv(), store);
    await store.waitForReservation();
    const losingResponses = await Promise.all(Array.from({ length: 19 }, () => login(loginRequest(wrongDerivedKey), allowedEnv(), store)));
    await expectThrottled(losingResponses);
    store.releaseHeldReservation();
    const winner = await winnerPromise;

    expect(winner.status).toBe(204);
    expect(winner.headers.get("Set-Cookie")).toBeTruthy();
    expect((await readThrottle(store)).state).toMatchObject({ failures: 0, not_before: null });
    expect(sign).toHaveBeenCalledTimes(2);
    sign.mockRestore();
  });

  it("issues a cookie and resets throttle for a single correct request", async () => {
    const store = await seededLoginStore();
    const response = await login(loginRequest(derivedKey), allowedEnv(), store);
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBeTruthy();
    expect((await readThrottle(store)).state).toMatchObject({ failures: 0, not_before: null });
  });

  it("does not compare or write while a failure backoff is active", async () => {
    const store = await seededLoginStore();
    expect((await login(loginRequest(wrongDerivedKey), allowedEnv(), store)).status).toBe(401);
    store.resetObservations();
    const sign = vi.spyOn(crypto.subtle, "sign");

    const response = await login(loginRequest(derivedKey), allowedEnv(), store);

    expect(response.status).toBe(429);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(store.throttlePutCalls).toBe(0);
    expect(sign).not.toHaveBeenCalled();
    sign.mockRestore();
  });

  it.each([
    ["successful", derivedKey],
    ["failed", wrongDerivedKey],
  ])("fails closed when a %s comparison loses its reserved commit", async (_outcome, key) => {
    const store = await seededFreshLoginStore();
    store.holdFirstReservation();

    const responsePromise = login(loginRequest(key), allowedEnv(), store);
    await store.waitForReservation();
    const firstReservationState = await readThrottle(store);
    const laterReservation = await reserveAttempt(
      store,
      firstReservationState,
      Date.parse(firstReservationState.state.not_before!) + 1000,
    );
    store.releaseHeldReservation();
    const response = await responsePromise;

    expect(response.status).toBe(503);
    await expectCodes([response], "STORAGE_UNAVAILABLE");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect((await readThrottle(store)).state).toEqual(laterReservation.state);
  });

  it("permits one setup token comparison for concurrent authorize requests", async () => {
    const store = await seededThrottleStore();
    store.synchronizeThrottleReads(20);
    const digest = vi.spyOn(crypto.subtle, "digest");

    const responses = await Promise.all(Array.from(
      { length: 20 },
      () => authorizeSetup(setupRequest({ setup_token: wrongSetupToken }), allowedEnv(), store),
    ));

    expect(responses.filter((response) => response.status === 401)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(19);
    await expectCodes(responses.filter((response) => response.status === 401), "INVALID_CREDENTIALS");
    await expectThrottled(responses.filter((response) => response.status === 429));
    expect(store.throttlePutCalls).toBe(21);
    expect(store.successfulThrottlePuts).toBe(2);
    const setupComparisons = digest.mock.calls.filter((call) => bufferLength(call[1]) === 60);
    expect(setupComparisons).toHaveLength(1);
    digest.mockRestore();
  });

  it("does not write throttle state for structurally invalid bodies", async () => {
    for (const existingThrottle of [false, true]) {
      const store = new ObservedThrottleStore();
      if (existingThrottle) await seedThrottle(store);
      store.resetObservations();
      const before = store.puts.length;
      const response = await authorizeSetup(setupRequest({ setup_token: wrongSetupToken, extra: true }), allowedEnv(), store);
      expect(response.status).toBe(400);
      expect(store.throttlePutCalls).toBe(0);
      expect(store.puts.slice(before).filter((put) => put.key === THROTTLE_KEY)).toHaveLength(0);
    }

    const loginStore = await seededLoginStore();
    loginStore.resetObservations();
    const before = loginStore.puts.length;
    const response = await login(loginRequestBody({ derived_key: wrongDerivedKey, extra: true }), allowedEnv(), loginStore);
    expect(response.status).toBe(400);
    expect(loginStore.throttlePutCalls).toBe(0);
    expect(loginStore.puts.slice(before).filter((put) => put.key === THROTTLE_KEY)).toHaveLength(0);
  });

  it("records malformed setup token content as a credential failure", async () => {
    const store = await seededThrottleStore();
    const response = await authorizeSetup(setupRequest({ setup_token: "not-a-token=" }), allowedEnv(), store);
    expect(response.status).toBe(401);
    await expectCodes([response], "INVALID_CREDENTIALS");
    expect((await readThrottle(store)).state.failures).toBe(8);
  });
});

function allowedEnv(): Env {
  return { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) } };
}

async function seededLoginStore(): Promise<ObservedThrottleStore> {
  const store = await seededThrottleStore();
  await store.put(AUTH_KEY, stableJson(authObject));
  store.resetObservations();
  return store;
}

async function seededFreshLoginStore(): Promise<ObservedThrottleStore> {
  const store = new ObservedThrottleStore();
  await store.put(THROTTLE_KEY, stableJson({
    version: 1,
    failures: 0,
    not_before: null,
    updated_at: new Date().toISOString(),
  }));
  await store.put(AUTH_KEY, stableJson(authObject));
  store.resetObservations();
  return store;
}

async function seededThrottleStore(): Promise<ObservedThrottleStore> {
  const store = new ObservedThrottleStore();
  await seedThrottle(store);
  store.resetObservations();
  return store;
}

async function seedThrottle(store: MemoryObjectStore): Promise<void> {
  const now = Date.now();
  await store.put(THROTTLE_KEY, stableJson({
    version: 1,
    failures: 7,
    not_before: new Date(now - 1000).toISOString(),
    updated_at: new Date(now - 61_000).toISOString(),
  }));
}

function loginRequest(key: string): Request {
  return loginRequestBody({ derived_key: key });
}

function loginRequestBody(value: unknown): Request {
  return jsonRequest("/api/v1/session", value);
}

function setupRequest(value: unknown): Request {
  return jsonRequest("/api/v1/setup/authorize", value);
}

function jsonRequest(path: string, value: unknown): Request {
  const body = JSON.stringify(value);
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
    },
    body,
  });
}

async function expectCodes(responses: Response[], code: string): Promise<void> {
  for (const response of responses) expect(await response.clone().json()).toMatchObject({ error: { code } });
}

async function expectThrottled(responses: Response[]): Promise<void> {
  for (const response of responses) {
    expect(response.status).toBe(429);
    expect(await response.clone().json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  }
}

function bufferLength(value: BufferSource | undefined): number | undefined {
  if (value === undefined) return undefined;
  return value instanceof ArrayBuffer ? value.byteLength : value.byteLength;
}
