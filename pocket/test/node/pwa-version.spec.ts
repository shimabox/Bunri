import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import packageLock from "../../package-lock.json";
import packageJson from "../../package.json";
import { ApiClient, ApiError } from "../../public/api.js";

describe("application version", () => {
  it("uses the version API path with same-origin credentials", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const api = new ApiClient({ fetch: async (path, init) => {
      requests.push({ path: String(path), init: init ?? {} });
      return Response.json({ schema_version: 1, version: "0.2.0" });
    } });
    expect(await api.version()).toEqual({ schema_version: 1, version: "0.2.0" });
    expect(requests).toMatchObject([{ path: "/api/v1/version", init: { credentials: "same-origin" } }]);
  });

  it.each([
    null,
    {},
    { schema_version: 2, version: "0.2.0" },
    { schema_version: 1, version: "" },
    { schema_version: 1, version: "x".repeat(65) },
    { schema_version: 1, version: 2 },
  ])("rejects an invalid version response %#", async (body) => {
    const api = new ApiClient({ fetch: async () => Response.json(body) });
    await expect(api.version()).rejects.toEqual(expect.objectContaining({ status: 422, code: "INVALID_DOCUMENT" }));
  });

  it("routes unauthorized responses through the existing callback", async () => {
    let unauthorized = 0;
    const api = new ApiClient({
      fetch: async () => Response.json({ error: { code: "UNAUTHENTICATED" } }, { status: 401 }),
      onUnauthorized: () => { unauthorized += 1; },
    });
    await expect(api.version()).rejects.toBeInstanceOf(ApiError);
    expect(unauthorized).toBe(1);
  });

  it("renders success and failure text while guarding stale settings requests", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const loader = app.slice(app.indexOf("async function loadAppVersion"), app.indexOf("function showLogin(message)"));
    expect(html).toContain('id="app-version"');
    expect(loader).toContain("await api.version()");
    expect(loader).toContain('appVersion.textContent = `Bunri Pocket v${result.version}`');
    expect(loader).toContain('appVersion.textContent = "バージョンを取得できませんでした"');
    expect(loader).toMatch(/versionGeneration\.begin\(\)[\s\S]*?isCurrent\(generation\)[\s\S]*?settingsView\.hidden/);
    expect(app).toMatch(/name !== "settings"\) versionGeneration\.invalidate\(\)/);
  });

  it("keeps package and lockfile versions aligned with a semantic-version source of truth", () => {
    expect(packageLock.version).toBe(packageJson.version);
    expect(packageLock.packages[""].version).toBe(packageJson.version);
    expect(packageJson.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  });
});
