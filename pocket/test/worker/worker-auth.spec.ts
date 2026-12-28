import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { derivedKey, loginCookie, seedAuth, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const url = "https://example.test";

describe("Worker authentication", () => {
  beforeEach(seedAuth);

  it("returns only public KDF parameters", async () => {
    const response = await worker.fetch(new Request(`${url}/api/v1/auth/params`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schema_version: 1, kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 } });
  });

  it("requires same-origin login and issues a strict session cookie", async () => {
    const body = JSON.stringify({ derived_key: derivedKey });
    const contentHeaders = { "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length) };
    const missingOrigin = await worker.fetch(new Request(`${url}/api/v1/session`, { method: "POST", headers: contentHeaders, body }));
    expect(missingOrigin.status).toBe(403);
    const cookie = await loginCookie(worker);
    expect(cookie).toMatch(/^bp_session=v1\./);
    const response = await worker.fetch(new Request(`${url}/api/v1/session`, { method: "POST", headers: { Origin: url, ...contentHeaders }, body }));
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000");
  });

  it("rejects login without Content-Length before reading the body", async () => {
    let pulled = false;
    const response = await worker.fetch(new Request(`${url}/api/v1/session`, {
      method: "POST",
      headers: { Origin: url, "Content-Type": "application/json" },
      body: unreadBody(() => { pulled = true; }),
    }));
    expect(response.status).toBe(411);
    expect(await response.json()).toMatchObject({ error: { code: "LENGTH_REQUIRED" } });
    expect(pulled).toBe(false);
  });

  it("rejects an oversized declared login before reading the body", async () => {
    let pulled = false;
    const response = await worker.fetch(new Request(`${url}/api/v1/session`, {
      method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", "Content-Length": "4097" },
      body: unreadBody(() => { pulled = true; }),
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(pulled).toBe(false);
  });

  it("bounds a login body whose actual size exceeds its declared length", async () => {
    const response = await worker.fetch(new Request(`${url}/api/v1/session`, {
      method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", "Content-Length": "1" },
      body: new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(4097)); },
      }),
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
  });

  it("separates cookie and Bearer permissions", async () => {
    const cookie = await loginCookie(worker);
    const cookieUpload = await worker.fetch(new Request(`${url}/api/v1/upload/capabilities`, { headers: { Cookie: cookie } }));
    expect(cookieUpload.status).toBe(401);
    const bearerRead = await worker.fetch(new Request(`${url}/api/v1/library`, { headers: { Authorization: `Bearer ${uploadToken}` } }));
    expect(bearerRead.status).toBe(401);
    const bearerUpload = await worker.fetch(new Request(`${url}/api/v1/upload/capabilities`, { headers: { Authorization: `Bearer ${uploadToken}` } }));
    expect(bearerUpload.status).toBe(200);
  });

  it("clears invalid and logged-out session cookies", async () => {
    const invalid = await worker.fetch(new Request(`${url}/api/v1/library`, { headers: { Cookie: "bp_session=invalid" } }));
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const cookie = await loginCookie(worker);
    const logout = await worker.fetch(new Request(`${url}/api/v1/session`, { method: "DELETE", headers: { Cookie: cookie, Origin: url } }));
    expect(logout.status).toBe(204);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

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
