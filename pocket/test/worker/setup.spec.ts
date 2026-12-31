import { env, exports as workerExports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validAuthConfig } from "../../src/auth/auth-config";
import { decodeBase64Url, encodeBase64Url } from "../../src/auth/credentials";
import { createSession } from "../../src/auth/session";
import { buildAuthConfig } from "../../src/auth/setup";
import type { Env } from "../../src/env";
import workerModule from "../../src/index";
import { AUTH_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { derivedKey, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
// Called directly instead of through the exports, so that spies on the globals also apply to the routes.
const sameIsolateWorker = workerModule as unknown as { fetch(request: Request, env: Env): Promise<Response> };
const fixtureEnv = env as unknown as Env;
const url = "https://example.test";
const setupToken = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const kdf = { name: "PBKDF2-HMAC-SHA256" as const, iterations: 600000 as const, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 as const };

describe("first-run setup", () => {
  beforeEach(async () => {
    await fixtureEnv.POCKET_BUCKET.delete([AUTH_KEY, THROTTLE_KEY]);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("distinguishes absent, invalid, and completed auth", async () => {
    const required = await worker.fetch(new Request(`${url}/api/v1/setup/status`));
    expect(required.status).toBe(200);
    expect(required.headers.get("Cache-Control")).toBe("no-store");
    expect(await required.json()).toEqual({ schema_version: 1, state: "required" });

    await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, "not-json");
    const invalid = await worker.fetch(new Request(`${url}/api/v1/setup/status`));
    expect(invalid.status).toBe(503);
    expect(await invalid.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
  });

  it("authorizes with a distinct short-lived cookie and completes the existing auth schema", async () => {
    const authorization = await authorize();
    const cookieHeader = authorization.headers.get("Set-Cookie")!;
    expect(cookieHeader).toContain("bp_setup=v1.");
    expect(cookieHeader).toContain("HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=600");
    expect(cookieHeader).not.toContain("bp_session");
    const authorizationBody = await authorization.json() as { kdf: unknown };
    expect(authorizationBody.kdf).toMatchObject({ name: "PBKDF2-HMAC-SHA256", iterations: 600000, dk_len: 32 });

    const complete = await post("/api/v1/setup/complete", { derived_key: derivedKey }, cookieHeader.split(";", 1)[0]);
    expect(complete.status).toBe(200);
    const result = await complete.json() as { upload_token: string };
    expect(result.upload_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cookies = complete.headers.getSetCookie();
    expect(cookies.some((value) => value.startsWith("bp_session=v1.") && value.includes("Max-Age=2592000"))).toBe(true);
    expect(cookies.some((value) => value.startsWith("bp_setup=") && value.includes("Max-Age=0"))).toBe(true);

    const stored = await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY);
    expect(stored).not.toBeNull();
    const auth = await stored!.json() as { session_generation: number };
    expect(auth).toMatchObject({ schema_version: 1, setup_complete: true });
    expectInitialGeneration(auth.session_generation);

    const completed = await worker.fetch(new Request(`${url}/api/v1/setup/status`));
    expect(completed.status).toBe(404);
    expect(completed.headers.get("Set-Cookie")).toContain("bp_setup=;");
    const earlyAuthorize = await worker.fetch(new Request(`${url}/api/v1/setup/authorize`, { method: "POST" }));
    expect(earlyAuthorize.status).toBe(404);
    expect(await earlyAuthorize.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("starts the session generation from random bits instead of a fixed value", async () => {
    const generations = new Set<number>();
    for (let index = 0; index < 32; index += 1) {
      const auth = await buildAuthConfig(decodeBase64Url(derivedKey, 32), kdf, fixtureEnv.PASSWORD_PEPPER, uploadToken);
      expect(validAuthConfig(auth)).toBe(true);
      expectInitialGeneration(auth.session_generation);
      generations.add(auth.session_generation);
    }
    expect(generations.size).toBe(32);
  });

  it("rejects cookies issued before auth was deleted and set up again", async () => {
    const first = await completeFreshSetup();
    expect((await worker.fetch(new Request(`${url}/api/v1/version`, { headers: { Cookie: first.cookie } }))).status).toBe(200);

    await fixtureEnv.POCKET_BUCKET.delete([AUTH_KEY, THROTTLE_KEY]);
    const second = await completeFreshSetup();
    expect(second.generation).not.toBe(first.generation);
    const fixedStart = `bp_session=${await createSession(1, fixtureEnv.SESSION_HMAC_KEY)}`;
    for (const cookie of [first.cookie, fixedStart]) {
      for (const path of ["/api/v1/version", "/api/v1/library"]) {
        const rejected = await worker.fetch(new Request(`${url}${path}`, { headers: { Cookie: cookie } }));
        expect(rejected.status).toBe(401);
        expect(await rejected.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      }
    }
    expect((await worker.fetch(new Request(`${url}/api/v1/version`, { headers: { Cookie: second.cookie } }))).status).toBe(200);
  });

  it("allows only one concurrent complete response to reveal an upload token", async () => {
    const firstAuthorization = await authorize();
    const secondAuthorization = await authorize();
    const firstCookie = firstAuthorization.headers.get("Set-Cookie")!.split(";", 1)[0];
    const secondCookie = secondAuthorization.headers.get("Set-Cookie")!.split(";", 1)[0];
    const responses = await Promise.all([
      post("/api/v1/setup/complete", { derived_key: derivedKey }, firstCookie),
      post("/api/v1/setup/complete", { derived_key: derivedKey }, secondCookie),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    const bodies = await Promise.all(responses.map(async (response) => response.json()));
    expect(bodies.filter((body) => typeof (body as { upload_token?: unknown }).upload_token === "string")).toHaveLength(1);
  });

  it("rejects an invalid setup cookie without creating auth", async () => {
    const response = await post("/api/v1/setup/complete", { derived_key: derivedKey }, "bp_setup=v1.invalid.invalid");
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY)).toBeNull();
  });

  it("zeroes the derived key when a malformed pepper stops the completion", async () => {
    const cookie = (await authorize()).headers.get("Set-Cookie")!.split(";", 1)[0];
    const from = Uint8Array.from.bind(Uint8Array) as (...args: unknown[]) => Uint8Array;
    let decodedKey: Uint8Array | undefined;
    vi.spyOn(Uint8Array, "from").mockImplementation(((...args: unknown[]) => {
      const bytes = from(...args);
      // The route works on this same buffer, so its final content is visible here.
      if (encodeBase64Url(bytes) === derivedKey) decodedKey = bytes;
      return bytes;
    }) as typeof Uint8Array.from);

    const response = await sameIsolateWorker.fetch(
      postRequest("/api/v1/setup/complete", { derived_key: derivedKey }, cookie),
      { ...fixtureEnv, PASSWORD_PEPPER: "malformed" },
    );
    vi.restoreAllMocks();
    expect(decodedKey).toEqual(new Uint8Array(32));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
    expect(response.headers.get("Set-Cookie")).toContain("bp_setup=;");
    expect(await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY)).toBeNull();
  });

  it("requires same-origin POST and records malformed tokens as generic credential failures", async () => {
    const body = JSON.stringify({ setup_token: "not-a-token" });
    const missingOrigin = await worker.fetch(new Request(`${url}/api/v1/setup/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },
      body,
    }));
    expect(missingOrigin.status).toBe(403);
    expect(await fixtureEnv.POCKET_BUCKET.get(THROTTLE_KEY)).toBeNull();

    const invalid = await post("/api/v1/setup/authorize", { setup_token: "not-a-token" });
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    const throttle = await fixtureEnv.POCKET_BUCKET.get(THROTTLE_KEY);
    expect(throttle).not.toBeNull();
    const text = await throttle!.text();
    expect(JSON.parse(text)).toMatchObject({ failures: 1 });
    expect(text).not.toContain("not-a-token");
  });
});

function expectInitialGeneration(generation: number): void {
  expect(Number.isSafeInteger(generation)).toBe(true);
  expect(generation).toBeGreaterThanOrEqual(2 ** 32);
  expect(generation).toBeLessThan(2 ** 49);
}

async function completeFreshSetup(): Promise<{ cookie: string; generation: number }> {
  const authorization = await authorize();
  const complete = await post("/api/v1/setup/complete", { derived_key: derivedKey }, authorization.headers.get("Set-Cookie")!.split(";", 1)[0]);
  expect(complete.status).toBe(200);
  const cookie = complete.headers.getSetCookie().find((value) => value.startsWith("bp_session=v1."))!.split(";", 1)[0]!;
  const stored = await fixtureEnv.POCKET_BUCKET.get(AUTH_KEY);
  const { session_generation: generation } = await stored!.json() as { session_generation: number };
  expectInitialGeneration(generation);
  return { cookie, generation };
}

async function authorize(): Promise<Response> {
  const response = await post("/api/v1/setup/authorize", { setup_token: setupToken });
  expect(response.status).toBe(200);
  return response;
}

async function post(path: string, value: unknown, cookie?: string): Promise<Response> {
  return worker.fetch(postRequest(path, value, cookie));
}

function postRequest(path: string, value: unknown, cookie?: string): Request {
  const body = JSON.stringify(value);
  const headers: Record<string, string> = {
    Origin: url,
    "Content-Type": "application/json",
    "Content-Length": String(new TextEncoder().encode(body).length),
  };
  if (cookie !== undefined) headers.Cookie = cookie;
  return new Request(`${url}${path}`, { method: "POST", headers, body });
}
