import { exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;

describe("static PWA routing", () => {
  it("serves the application shell and web manifest", async () => {
    const index = await worker.fetch(new Request("https://example.test/"));
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("パスワードを確認しています…");
    const manifest = await worker.fetch(new Request("https://example.test/manifest.webmanifest"));
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({ name: "Bunri Pocket", short_name: "Bunri Pocket", lang: "ja", scope: "/", display: "standalone" });
  });

  it("adds the transport security header to static responses and not to API responses", async () => {
    const index = await worker.fetch(new Request("https://example.test/"));
    expect(index.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(index.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    const api = await worker.fetch(new Request("https://example.test/api/v1/unknown"));
    expect(api.headers.get("Strict-Transport-Security")).toBeNull();
  });

  it("serves the SVG favicon", async () => {
    const response = await worker.fetch(new Request("https://example.test/favicon.svg"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("image/svg+xml");
    expect(await response.text()).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
  });

  it("serves the song search module", async () => {
    const response = await worker.fetch(new Request("https://example.test/song-search.js"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("javascript");
    expect(await response.text()).toContain("export function normalizeSearchText");
  });

  it("redirects the ICO favicon to the SVG favicon", async () => {
    const response = await worker.fetch(new Request("https://example.test/favicon.ico", { redirect: "manual" }));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/favicon.svg");
  });

  it("does not fall through unknown API routes to the static index", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/v1/unknown"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
