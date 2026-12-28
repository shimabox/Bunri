import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import packageJson from "../../package.json";
import manifest from "../../fixtures/protocol-v1/valid/manifest-v1-unknown-fields.json";
import baseManifest from "../../fixtures/protocol-v1/valid/manifest-v1.json";
import panSplitManifest from "../../fixtures/protocol-v1/valid/manifest-v1-pan-split.json";
import badMajor from "../../fixtures/protocol-v1/invalid/manifest-bad-major.json";
import { stableJson } from "../../src/protocol/stable-json";
import { fixtureEnv, seedAuth, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const url = "https://example.test/api/v1/upload/manifest/0123456789ab";

describe("conditional JSON upload", () => {
  beforeEach(async () => {
    await seedAuth();
    await fixtureEnv.POCKET_BUCKET.delete("tracks/0123456789ab/manifest.json");
  });

  it("creates, canonicalizes, preserves unknown fields, and replaces by ETag", async () => {
    const created = await worker.fetch(put(manifest, { "If-None-Match": "*" }));
    expect(created.status).toBe(201);
    const etag = created.headers.get("ETag")!;
    const get = await worker.fetch(new Request(url, { headers: auth() }));
    expect(get.status).toBe(200);
    const text = await get.text();
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain('"future_asset":"kept"');
    expect((await worker.fetch(put(manifest, { "If-Match": etag }))).status).toBe(200);
    expect((await worker.fetch(put(manifest, { "If-Match": '"stale"' }))).status).toBe(412);
  });

  it("requires correct conditions and document identity", async () => {
    expect((await worker.fetch(put(manifest))).status).toBe(428);
    expect((await worker.fetch(put({ ...manifest, song_id: "ffffffffffff" }, { "If-None-Match": "*" }))).status).toBe(422);
    expect((await worker.fetch(put(badMajor, { "If-None-Match": "*" }))).status).toBe(409);
  });

  it.each([
    ["manifest-v1.json", baseManifest],
    ["manifest-v1-unknown-fields.json", manifest],
  ])("keeps accepting the existing two-stem fixture %s", async (_name, document) => {
    expect((await worker.fetch(put(document, { "If-None-Match": "*" }))).status).toBe(201);
    const etag = (await worker.fetch(new Request(url, { method: "HEAD", headers: auth() }))).headers.get("ETag")!;
    expect((await worker.fetch(put(document, { "If-Match": etag }))).status).toBe(200);
  });

  it("accepts and preserves pan split instruments with left and right stems", async () => {
    const created = await worker.fetch(put(panSplitManifest, { "If-None-Match": "*" }));
    expect(created.status).toBe(201);
    const text = await (await worker.fetch(new Request(url, { headers: auth() }))).text();
    expect(text).toBe(stableJson(panSplitManifest));
    const stored = JSON.parse(text) as typeof panSplitManifest;
    expect(stored.instruments.map((instrument) => instrument.pan_split)).toEqual(["left_right", "single", "left_right"]);
    expect(stored.instruments[0]!.stems.map((stem) => [stem.role, stem.path])).toEqual([
      ["target", "guitar.mp3"],
      ["backing", "guitar.backing.mp3"],
      ["left", "guitar.left.mp3"],
      ["right", "guitar.right.mp3"],
    ]);
    expect(text).toContain('"future_asset":"kept"');
    expect((await worker.fetch(put(panSplitManifest, { "If-Match": created.headers.get("ETag")! }))).status).toBe(200);
  });

  it.each<[string, unknown, Array<Record<string, unknown>>]>([
    ["left_right with two stems", "left_right", [stem("target"), stem("backing")]],
    ["single with two stems", "single", [stem("target"), stem("backing")]],
    ["left_right with four stems", "left_right", [stem("target"), stem("backing"), stem("left"), stem("right")]],
  ])("accepts %s", async (_name, panSplit, stems) => {
    expect((await worker.fetch(put(guitarManifest(panSplit, stems), { "If-None-Match": "*" }))).status).toBe(201);
  });

  it.each<[string, unknown, Array<Record<string, unknown>>]>([
    ["four stems without pan_split", undefined, [stem("target"), stem("backing"), stem("left"), stem("right")]],
    ["four stems with single", "single", [stem("target"), stem("backing"), stem("left"), stem("right")]],
    ["left only with three stems", "left_right", [stem("target"), stem("backing"), stem("left")]],
    ["duplicated left", "left_right", [stem("target"), stem("backing"), stem("left"), stem("left")]],
    ["unknown pan_split", "center", [stem("target"), stem("backing")]],
    ["left path for another target", "left_right", [stem("target"), stem("backing"), stem("left", "bass.left.mp3"), stem("right")]],
  ])("rejects %s with 422 without changing the stored manifest", async (_name, panSplit, stems) => {
    const key = "tracks/0123456789ab/manifest.json";
    const created = await worker.fetch(put(baseManifest, { "If-None-Match": "*" }));
    expect(created.status).toBe(201);
    const before = await (await fixtureEnv.POCKET_BUCKET.get(key))!.text();
    const response = await worker.fetch(put(guitarManifest(panSplit, stems), { "If-Match": created.headers.get("ETag")! }));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_DOCUMENT" } });
    expect(await (await fixtureEnv.POCKET_BUCKET.get(key))!.text()).toBe(before);
    await fixtureEnv.POCKET_BUCKET.delete(key);
    const createOnly = await worker.fetch(put(guitarManifest(panSplit, stems), { "If-None-Match": "*" }));
    expect(createOnly.status).toBe(422);
    expect(await fixtureEnv.POCKET_BUCKET.head(key)).toBeNull();
  });

  it("advertises pan split, password reset, and the running version without changing the existing capabilities", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/v1/upload/capabilities", { headers: auth() }));
    expect(response.status).toBe(200);
    const { app, ...body } = await response.json() as { app: unknown; features: Record<string, unknown> };
    expect(app).toEqual({ version: packageJson.version });
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(body).toEqual({
      api: { major: 1 },
      schemas: { manifest: { major: 1, latest: "1.1" }, library: { major: 1, latest: "1.0" } },
      limits: { media_bytes: 94_371_840, json_bytes: 1_048_576 },
      media: { content_types: ["audio/mpeg"], hash: "SHA-256", conditional_json_put: true },
      features: { pan_split: true, password_reset: true },
    });
    const { password_reset: passwordReset, ...existingFeatures } = body.features;
    expect(passwordReset).toBe(true);
    expect({ ...body, features: existingFeatures }).toEqual({
      api: { major: 1 },
      schemas: { manifest: { major: 1, latest: "1.1" }, library: { major: 1, latest: "1.0" } },
      limits: { media_bytes: 94_371_840, json_bytes: 1_048_576 },
      media: { content_types: ["audio/mpeg"], hash: "SHA-256", conditional_json_put: true },
      features: { pan_split: true },
    });
  });
});

function stem(role: string, path = role === "target" ? "guitar.mp3" : `guitar.${role}.mp3`): Record<string, unknown> {
  return { role, path, content_type: "audio/mpeg", bytes: 24, sha256: "0".repeat(64) };
}

function guitarManifest(panSplit: unknown, stems: Array<Record<string, unknown>>): unknown {
  const instrument: Record<string, unknown> = { target: "guitar", label: "Guitar", stems };
  if (panSplit !== undefined) instrument.pan_split = panSplit;
  return { ...baseManifest, schema_version: "1.1", instruments: [instrument] };
}

function auth(): Record<string, string> { return { Authorization: `Bearer ${uploadToken}` }; }
function put(value: unknown, extra: Record<string, string> = {}): Request {
  const body = JSON.stringify(value);
  return new Request(url, { method: "PUT", headers: { ...auth(), "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length), ...extra }, body });
}
