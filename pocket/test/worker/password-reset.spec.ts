import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import libraryDocument from "../../fixtures/protocol-v1/valid/library-v1.json";
import { decodeBase64Url, encodeBase64Url, hmacSha256, sha256Utf8 } from "../../src/auth/credentials";
import type { Env } from "../../src/env";
import { AUTH_KEY, LIBRARY_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import { resetPassword } from "../../src/routes/password-reset";
import type { ObjectCondition, ObjectMetadata, StoredObject } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, derivedKey, fixtureEnv, loginCookie, seedAuth, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const origin = "https://example.test";
const resetUrl = `${origin}/api/v1/password/reset`;
const songId = "0123456789ab";
const trackKeys = [`tracks/${songId}/manifest.json`, `tracks/${songId}/guitar.mp3`];
const newSalt = "EBESExQVFhcYGRobHB0eHw";
const newDerivedKey = "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI";
const newPasswordMac = "upRQZsuie0xA5spVnipUu2Isb1T2_KPlnekEScOwrCk";
const fixedKdf = { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: newSalt, dk_len: 32 };
const resetAuthObject = {
  ...authObject,
  kdf: { ...authObject.kdf, salt: newSalt },
  password_mac: { ...authObject.password_mac, digest: newPasswordMac },
  session_generation: authObject.session_generation + 1,
};

interface ResetOptions {
  token?: string | null;
  authorization?: string;
  origin?: string;
  cookie?: string;
  body?: string;
  headers?: Record<string, string>;
}

describe("password reset", () => {
  beforeEach(async () => {
    await seedAuth();
    await fixtureEnv.POCKET_BUCKET.delete([LIBRARY_KEY, ...trackKeys]);
  });

  it("replaces only the salt, password MAC, and session generation", async () => {
    const seeded = {
      ...authObject,
      kdf: { ...authObject.kdf, future_kdf_field: "kept" },
      password_mac: { ...authObject.password_mac, future_mac_field: "kept" },
      future_field: { value: 7 },
    };
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson(seeded));
    const response = await worker.fetch(resetRequest());
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(await response.text()).toBe("");

    const expectedMac = encodeBase64Url(await hmacSha256(decodeBase64Url(fixtureEnv.PASSWORD_PEPPER, 32), decodeBase64Url(newDerivedKey, 32)));
    expect(expectedMac).toBe(newPasswordMac);
    const text = await authText();
    expect(JSON.parse(text!)).toEqual({
      ...seeded,
      kdf: { ...seeded.kdf, salt: newSalt },
      password_mac: { ...seeded.password_mac, digest: expectedMac },
      session_generation: 2,
    });
    expect(text).toBe(stableJson(JSON.parse(text!)));
    const params = await worker.fetch(new Request(`${origin}/api/v1/auth/params`));
    expect(await params.json()).toEqual({ schema_version: 1, kdf: { ...seeded.kdf, salt: newSalt } });
  });

  it("logs out every device and accepts only the new derived key", async () => {
    const first = await loginCookie(worker);
    const second = await loginCookie(worker);
    expect((await worker.fetch(resetRequest())).status).toBe(204);

    for (const cookie of [first, second]) {
      const library = await worker.fetch(new Request(`${origin}/api/v1/library`, { headers: { Cookie: cookie } }));
      expect(library.status).toBe(401);
      expect(await library.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      expect((await worker.fetch(new Request(`${origin}/api/v1/version`, { headers: { Cookie: cookie } }))).status).toBe(401);
      expect((await worker.fetch(new Request(`${origin}/api/v1/session`, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } }))).status).toBe(401);
    }

    // The successful login comes first so the failed one is not answered by the login throttle.
    const fresh = await login(newDerivedKey);
    expect(fresh.status).toBe(204);
    const freshCookie = fresh.headers.get("Set-Cookie")!.split(";", 1)[0]!;
    expect((await worker.fetch(new Request(`${origin}/api/v1/version`, { headers: { Cookie: freshCookie } }))).status).toBe(200);
    const stale = await login(derivedKey);
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
  });

  it("keeps the upload token, the library, and the tracks usable and unchanged", async () => {
    await fixtureEnv.POCKET_BUCKET.put(LIBRARY_KEY, stableJson(libraryDocument));
    await fixtureEnv.POCKET_BUCKET.put(trackKeys[0]!, "manifest");
    await fixtureEnv.POCKET_BUCKET.put(trackKeys[1]!, "media");
    const before = await bucketSnapshot();
    expect(Object.keys(before)).toEqual(expect.arrayContaining([LIBRARY_KEY, ...trackKeys]));
    expect((await worker.fetch(resetRequest())).status).toBe(204);
    expect(await bucketSnapshot()).toEqual(before);
    expect(JSON.parse((await authText())!).upload_token_hash).toEqual(authObject.upload_token_hash);

    const bearer = { Authorization: `Bearer ${uploadToken}` };
    expect((await worker.fetch(new Request(`${origin}/api/v1/upload/capabilities`, { headers: bearer }))).status).toBe(200);
    const head = await worker.fetch(new Request(`${origin}/api/v1/upload/library`, { method: "HEAD", headers: bearer }));
    const libraryBody = JSON.stringify(libraryDocument);
    const put = await worker.fetch(new Request(`${origin}/api/v1/upload/library`, {
      method: "PUT",
      headers: { ...bearer, "Content-Type": "application/json", "Content-Length": String(byteLength(libraryBody)), "If-Match": head.headers.get("ETag")! },
      body: libraryBody,
    }));
    expect(put.status).toBe(200);
    expect((await worker.fetch(new Request(`${origin}/api/v1/tracks/${songId}`, { method: "DELETE", headers: bearer }))).status).toBe(204);
    for (const key of trackKeys) expect(await fixtureEnv.POCKET_BUCKET.head(key)).toBeNull();
  });

  it("requires the upload Bearer token and ignores cookies", async () => {
    const cookie = await loginCookie(worker);
    const before = await authText();
    const rejected: ResetOptions[] = [
      { token: null },
      { token: null, cookie },
      { token: "invalid-token" },
      { authorization: uploadToken },
      { authorization: `Basic ${uploadToken}` },
      { authorization: `Bearer ${uploadToken} extra` },
      { authorization: `bearer ${uploadToken}` },
      { token: "invalid-token", headers: { "Content-Type": "text/plain" } },
    ];
    for (const options of rejected) {
      const response = await worker.fetch(resetRequest(options));
      expect(response.status, JSON.stringify(options)).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(await authText()).toBe(before);
    }

    const accepted = await worker.fetch(resetRequest({ cookie: "bp_session=invalid" }));
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get("Set-Cookie")).toBeNull();
  });

  it("permits a missing or same-origin Origin and rejects a cross-origin one before the token", async () => {
    const before = await authText();
    for (const options of [{ origin: "https://evil.test" }, { origin: "https://evil.test", token: "invalid-token" }, { origin: "null" }]) {
      const response = await worker.fetch(resetRequest(options));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "ORIGIN_MISMATCH" } });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(await authText()).toBe(before);
    }
    expect((await worker.fetch(resetRequest())).status).toBe(204);
    await seedAuth();
    expect((await worker.fetch(resetRequest({ origin }))).status).toBe(204);
  });

  it("never creates or repairs auth", async () => {
    await fixtureEnv.POCKET_BUCKET.delete(AUTH_KEY);
    const absent = await worker.fetch(resetRequest());
    expect(absent.status).toBe(503);
    expect(await absent.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(await fixtureEnv.POCKET_BUCKET.head(AUTH_KEY)).toBeNull();

    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, "not-json");
    const broken = await worker.fetch(resetRequest());
    expect(broken.status).toBe(503);
    expect(await broken.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(await authText()).toBe("not-json");
  });

  it("applies the bounded JSON contract of first-run setup", async () => {
    const body = resetBody();
    const length = byteLength(body);
    let pulled = false;
    const cases: Array<[string, ResetOptions | Request, number, string]> = [
      ["other content type", { headers: { "Content-Type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["content type with a parameter", { headers: { "Content-Type": "application/json; charset=utf-8" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["missing length", streamRequest(new TextEncoder().encode(body)), 411, "LENGTH_REQUIRED"],
      ["non-decimal length", { headers: { "Content-Length": "0x10" } }, 400, "BAD_REQUEST"],
      ["signed length", { headers: { "Content-Length": "-1" } }, 400, "BAD_REQUEST"],
      ["zero length", { headers: { "Content-Length": "0" } }, 400, "BAD_REQUEST"],
      ["body longer than declared", { headers: { "Content-Length": String(length - 1) } }, 400, "BAD_REQUEST"],
      ["body shorter than declared", { headers: { "Content-Length": String(length + 1) } }, 400, "BAD_REQUEST"],
      ["declared length over the limit", streamRequest(unreadBody(() => { pulled = true; }), "4097"), 413, "PAYLOAD_TOO_LARGE"],
      ["body over the limit", streamRequest(new Uint8Array(4097).fill(0x20), "100"), 413, "PAYLOAD_TOO_LARGE"],
      ["malformed JSON", { body: "{" }, 400, "BAD_REQUEST"],
      ["array body", { body: "[]" }, 400, "BAD_REQUEST"],
      ["missing derived_key", { body: JSON.stringify({ kdf: fixedKdf }) }, 400, "BAD_REQUEST"],
      ["missing kdf", { body: JSON.stringify({ derived_key: newDerivedKey }) }, 400, "BAD_REQUEST"],
      ["extra top-level key", { body: JSON.stringify({ kdf: fixedKdf, derived_key: newDerivedKey, password: "x" }) }, 400, "BAD_REQUEST"],
      ["missing kdf key", { body: resetBody({ kdf: { name: fixedKdf.name, iterations: 600000, salt: newSalt } }) }, 400, "BAD_REQUEST"],
      ["extra kdf key", { body: resetBody({ kdf: { ...fixedKdf, hash: "SHA-256" } }) }, 400, "BAD_REQUEST"],
      ["kdf is not an object", { body: resetBody({ kdf: [] }) }, 400, "BAD_REQUEST"],
      ["iterations is a string", { body: resetBody({ kdf: { ...fixedKdf, iterations: "600000" } }) }, 400, "BAD_REQUEST"],
      ["dk_len is a string", { body: resetBody({ kdf: { ...fixedKdf, dk_len: "32" } }) }, 400, "BAD_REQUEST"],
      ["name is not a string", { body: resetBody({ kdf: { ...fixedKdf, name: null } }) }, 400, "BAD_REQUEST"],
      ["salt is not a string", { body: resetBody({ kdf: { ...fixedKdf, salt: 16 } }) }, 400, "BAD_REQUEST"],
      ["derived_key is not a string", { body: resetBody({ derived_key: 32 }) }, 400, "BAD_REQUEST"],
      ["salt of 15 bytes", { body: resetBody({ kdf: { ...fixedKdf, salt: encodeBase64Url(new Uint8Array(15)) } }) }, 400, "BAD_REQUEST"],
      ["salt of 17 bytes", { body: resetBody({ kdf: { ...fixedKdf, salt: encodeBase64Url(new Uint8Array(17)) } }) }, 400, "BAD_REQUEST"],
      ["padded salt", { body: resetBody({ kdf: { ...fixedKdf, salt: `${newSalt}==` } }) }, 400, "BAD_REQUEST"],
      ["non-canonical salt", { body: resetBody({ kdf: { ...fixedKdf, salt: `${newSalt.slice(0, -1)}x` } }) }, 400, "BAD_REQUEST"],
      ["derived_key of 31 bytes", { body: resetBody({ derived_key: encodeBase64Url(new Uint8Array(31)) }) }, 400, "BAD_REQUEST"],
      ["derived_key of 33 bytes", { body: resetBody({ derived_key: encodeBase64Url(new Uint8Array(33)) }) }, 400, "BAD_REQUEST"],
      ["non-canonical derived_key", { body: resetBody({ derived_key: `${newDerivedKey.slice(0, -1)}J` }) }, 400, "BAD_REQUEST"],
    ];
    const before = await authText();
    for (const [label, input, status, code] of cases) {
      const response = await worker.fetch(input instanceof Request ? input : resetRequest(input));
      expect(response.status, label).toBe(status);
      expect(await response.json(), label).toMatchObject({ error: { code } });
      expect(await authText(), label).toBe(before);
    }
    expect(pulled).toBe(false);
  });

  it("rejects KDF parameters other than the fixed ones without changing auth", async () => {
    const before = await authText();
    const cases: Array<Record<string, unknown>> = [
      { ...fixedKdf, iterations: 600001 },
      { ...fixedKdf, iterations: 599999 },
      { ...fixedKdf, name: "PBKDF2-HMAC-SHA512" },
      { ...fixedKdf, dk_len: 16 },
      { ...fixedKdf, iterations: 1, salt: "not base64url!" },
    ];
    for (const kdf of cases) {
      const response = await worker.fetch(resetRequest({ body: resetBody({ kdf }) }));
      expect(response.status, JSON.stringify(kdf)).toBe(422);
      expect(await response.json()).toMatchObject({ error: { code: "UNSUPPORTED_KDF" } });
      expect(await authText()).toBe(before);
    }
  });

  it("fails closed at the maximum session generation", async () => {
    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson({ ...authObject, session_generation: Number.MAX_SAFE_INTEGER }));
    const before = await authText();
    const response = await worker.fetch(resetRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(await authText()).toBe(before);
  });

  it("fails closed when the pepper cannot be decoded", async () => {
    for (const pepper of ["", "too-short", encodeBase64Url(new Uint8Array(31)), `${fixtureEnv.PASSWORD_PEPPER}=`]) {
      const store = await memoryStore();
      const before = store.text(AUTH_KEY);
      const response = await resetPassword(resetRequest(), { ...fixtureEnv, PASSWORD_PEPPER: pepper }, store);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
      expect(store.text(AUTH_KEY)).toBe(before);
      expect(authPuts(store)).toEqual([]);
    }
  });

  it("fails closed on storage errors without an unconditional write", async () => {
    const unreadable = await memoryStore(FailingStore);
    unreadable.failGet = true;
    const readFailure = await resetPassword(resetRequest(), fixtureEnv, unreadable);
    expect(readFailure.status).toBe(503);
    expect(await readFailure.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });

    const unwritable = await memoryStore(FailingStore);
    unwritable.failPut = true;
    const before = unwritable.text(AUTH_KEY);
    const writeFailure = await resetPassword(resetRequest(), fixtureEnv, unwritable);
    expect(writeFailure.status).toBe(503);
    expect(await writeFailure.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(unwritable.text(AUTH_KEY)).toBe(before);
  });

  it("re-checks the Bearer token against the snapshot it writes to", async () => {
    const store = await memoryStore();
    const rotated = { ...authObject, upload_token_hash: { algorithm: "SHA-256", digest: encodeBase64Url(await sha256Utf8("rotated-token")) } };
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => { await store.put(AUTH_KEY, stableJson(rotated)); };
    const response = await resetPassword(resetRequest(), fixtureEnv, store);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect(store.text(AUTH_KEY)).toBe(stableJson(rotated));
  });

  it("re-evaluates a CAS conflict from the latest generation without double-incrementing", async () => {
    const store = await memoryStore();
    store.conflictKey = AUTH_KEY;
    store.conflicts = 1;
    store.onConflict = async () => {
      const current = JSON.parse(store.text(AUTH_KEY)!);
      await store.put(AUTH_KEY, stableJson({ ...current, session_generation: 2, future_field: "kept" }));
    };
    const seededPuts = store.puts.length;
    const response = await resetPassword(resetRequest(), fixtureEnv, store);
    expect(response.status).toBe(204);
    expect(JSON.parse(store.text(AUTH_KEY)!)).toEqual({ ...resetAuthObject, session_generation: 3, future_field: "kept" });
    const attempts = store.puts.slice(seededPuts).filter((put) => put.condition !== undefined);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((put) => put.key === AUTH_KEY && put.condition !== undefined && "etagMatches" in put.condition)).toBe(true);
  });

  it("gives up after eight CAS conflicts without changing auth", async () => {
    const store = await memoryStore();
    const before = store.text(AUTH_KEY);
    store.conflictKey = AUTH_KEY;
    store.conflicts = 8;
    const response = await resetPassword(resetRequest(), fixtureEnv, store);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STORAGE_UNAVAILABLE" } });
    expect(store.text(AUTH_KEY)).toBe(before);
    expect(store.conflicts).toBe(0);
    expect(authPuts(store)).toHaveLength(8);
  });

  it("writes auth only with a conditional put", async () => {
    const store = await memoryStore();
    expect((await resetPassword(resetRequest(), fixtureEnv, store)).status).toBe(204);
    const puts = authPuts(store);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.condition).toHaveProperty("etagMatches");
    expect(JSON.parse(store.text(AUTH_KEY)!)).toEqual(resetAuthObject);
    expect([...store.entries.keys()].sort()).toEqual([AUTH_KEY, THROTTLE_KEY]);
  });

  it("stays outside the login throttle and the rate limiter", async () => {
    const throttle = stableJson({ failures: 3, not_before: new Date(Date.now() + 60_000).toISOString(), updated_at: new Date().toISOString(), version: 1 });
    const store = await memoryStore();
    await store.put(THROTTLE_KEY, throttle);
    const limited: string[] = [];
    const env: Env = { ...fixtureEnv, LOGIN_RATE_LIMITER: { limit: async ({ key }) => { limited.push(key); return { success: false }; } } };
    const response = await resetPassword(resetRequest(), env, store);
    expect(response.status).toBe(204);
    expect(limited).toEqual([]);
    expect(store.text(THROTTLE_KEY)).toBe(throttle);
    expect(store.puts.filter((put) => put.key === THROTTLE_KEY)).toHaveLength(2);

    await fixtureEnv.POCKET_BUCKET.put(THROTTLE_KEY, throttle);
    expect((await worker.fetch(resetRequest())).status).toBe(204);
    expect(await (await fixtureEnv.POCKET_BUCKET.get(THROTTLE_KEY))!.text()).toBe(throttle);
    const waiting = await login(newDerivedKey);
    expect(waiting.status).toBe(429);
    expect(await waiting.json()).toMatchObject({ error: { code: "LOGIN_THROTTLED" } });
    expect(Number(waiting.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
  });

  it("keeps the Bearer token and the derived key out of responses, logs, and storage", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const exposed: string[] = [];
    try {
      const requests: Array<[ResetOptions, number]> = [
        [{}, 204],
        [{ token: "invalid-token" }, 401],
        [{ origin: "https://evil.test" }, 403],
        [{ headers: { "Content-Length": "1" } }, 400],
        [{ body: resetBody({ kdf: { ...fixedKdf, iterations: 1 } }) }, 422],
        [{ body: resetBody({ kdf: { ...fixedKdf, salt: "AA" } }) }, 400],
      ];
      for (const [options, status] of requests) {
        const store = await memoryStore();
        await store.put(LIBRARY_KEY, stableJson(libraryDocument));
        const response = await resetPassword(resetRequest(options), fixtureEnv, store);
        expect(response.status).toBe(status);
        exposed.push(JSON.stringify([...response.headers]), await response.text());
        for (const key of store.entries.keys()) exposed.push(store.text(key)!);
      }
      const unavailable = await resetPassword(resetRequest(), { ...fixtureEnv, PASSWORD_PEPPER: "invalid" }, await memoryStore());
      expect(unavailable.status).toBe(503);
      exposed.push(JSON.stringify([...unavailable.headers]), await unavailable.text());
      for (const spy of spies) exposed.push(JSON.stringify(spy.mock.calls));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    for (const text of exposed) {
      expect(text).not.toContain(uploadToken);
      expect(text).not.toContain(newDerivedKey);
      expect(text).not.toContain("invalid-token");
    }
  });

  it("allows only POST", async () => {
    for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
      const response = await worker.fetch(new Request(resetUrl, { method, headers: { Authorization: `Bearer ${uploadToken}` } }));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });
});

function resetBody(overrides: { kdf?: unknown; derived_key?: unknown } = {}): string {
  return JSON.stringify({ kdf: fixedKdf, derived_key: newDerivedKey, ...overrides });
}

function resetRequest(options: ResetOptions = {}): Request {
  const body = options.body ?? resetBody();
  const headers = new Headers({ "Content-Type": "application/json", "Content-Length": String(byteLength(body)) });
  const token = options.token === undefined ? uploadToken : options.token;
  if (options.authorization !== undefined) headers.set("Authorization", options.authorization);
  else if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (options.origin !== undefined) headers.set("Origin", options.origin);
  if (options.cookie !== undefined) headers.set("Cookie", options.cookie);
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return new Request(resetUrl, { method: "POST", headers, body });
}

function streamRequest(body: Uint8Array | ReadableStream<Uint8Array>, contentLength?: string): Request {
  const headers = new Headers({ Authorization: `Bearer ${uploadToken}`, "Content-Type": "application/json" });
  if (contentLength !== undefined) headers.set("Content-Length", contentLength);
  const stream = body instanceof ReadableStream ? body : new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(body); controller.close(); },
  });
  return new Request(resetUrl, { method: "POST", headers, body: stream });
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

async function login(key: string): Promise<Response> {
  const body = JSON.stringify({ derived_key: key });
  return worker.fetch(new Request(`${origin}/api/v1/session`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(byteLength(body)) },
    body,
  }));
}

async function authText(): Promise<string | undefined> {
  return (await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY))?.text();
}

async function bucketSnapshot(): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const object of (await fixtureEnv.POCKET_BUCKET.list()).objects) {
    if (object.key !== AUTH_KEY) snapshot[object.key] = `${object.etag} ${await (await fixtureEnv.POCKET_BUCKET.get(object.key))!.text()}`;
  }
  return snapshot;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function authPuts(store: MemoryObjectStore): MemoryObjectStore["puts"] {
  return store.puts.filter((put) => put.key === AUTH_KEY && put.condition !== undefined);
}

async function memoryStore<T extends MemoryObjectStore = MemoryObjectStore>(Store: new () => T = MemoryObjectStore as new () => T): Promise<T> {
  const store = new Store();
  await store.put(AUTH_KEY, stableJson(authObject));
  await store.put(THROTTLE_KEY, stableJson({ failures: 0, not_before: null, updated_at: new Date().toISOString(), version: 1 }));
  return store;
}

class FailingStore extends MemoryObjectStore {
  failGet = false;
  failPut = false;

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
    if (this.failPut) throw new Error("injected put failure");
    return super.put(key, body, options);
  }
}
