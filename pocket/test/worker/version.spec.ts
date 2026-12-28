import { env, exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import packageJson from "../../package.json";
import { AUTH_KEY } from "../../src/protocol/keys";
import type { Env } from "../../src/env";
import { loginCookie, seedAuth } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const fixtureEnv = env as unknown as Env;
const url = "https://example.test/api/v1/version";

describe("version endpoint", () => {
  beforeEach(seedAuth);

  it("returns the package version with private response headers for a valid session", async () => {
    const cookie = await loginCookie(worker);
    const response = await worker.fetch(new Request(url, { headers: { Cookie: cookie } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await response.json()).toEqual({ schema_version: 1, version: packageJson.version });
  });

  it("requires a valid session cookie", async () => {
    const response = await worker.fetch(new Request(url));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  });

  it("allows only GET", async () => {
    const response = await worker.fetch(new Request(url, { method: "POST" }));
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });

  it("fails closed when authentication is unavailable", async () => {
    await fixtureEnv.POCKET_BUCKET.delete(AUTH_KEY);
    const response = await worker.fetch(new Request(url));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_UNAVAILABLE" } });
  });
});
