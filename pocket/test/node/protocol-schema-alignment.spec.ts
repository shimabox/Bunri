import { readFile } from "node:fs/promises";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { validateLibrary, validateManifest } from "../../src/protocol/validate";

const root = new URL("../../", import.meta.url);
const ajv = new Ajv({ allErrors: true, strict: true });
addFormats(ajv);
const manifestValidator = ajv.compile(
  JSON.parse(await readFile(new URL("schemas/manifest-v1.schema.json", root), "utf8")),
);
const libraryValidator = ajv.compile(
  JSON.parse(await readFile(new URL("schemas/library-v1.schema.json", root), "utf8")),
);

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(path, root), "utf8"));
}

describe("protocol schema and runtime validator alignment", () => {
  it.each([
    "fixtures/protocol-v1/valid/manifest-v1.json",
    "fixtures/protocol-v1/valid/manifest-v1-no-original.json",
    "fixtures/protocol-v1/valid/manifest-v1-unknown-fields.json",
  ])("accepts valid manifest %s in both layers", async (path) => {
    const document = await json(path);
    expect(manifestValidator(document)).toBe(true);
    expect(validateManifest(document).ok).toBe(true);
  });

  it("accepts the valid library in both layers", async () => {
    const document = await json("fixtures/protocol-v1/valid/library-v1.json");
    expect(libraryValidator(document)).toBe(true);
    expect(validateLibrary(document).ok).toBe(true);
  });

  it.each([
    "manifest-bad-major.json",
    "manifest-missing-backing.json",
    "manifest-invalid-path.json",
    "manifest-reserved-target.json",
    "manifest-wav-path.json",
  ])("rejects schema-invalid manifest %s in both layers", async (name) => {
    const document = await json(`fixtures/protocol-v1/invalid/${name}`);
    expect(manifestValidator(document)).toBe(false);
    expect(validateManifest(document).ok).toBe(false);
  });

  it.each(["manifest-bad-cache-key.json", "manifest-duplicate-target.json"])(
    "rejects cross-field-only manifest %s only at runtime",
    async (name) => {
      const document = await json(`fixtures/protocol-v1/invalid/${name}`);
      expect(manifestValidator(document)).toBe(true);
      expect(validateManifest(document)).toMatchObject({ ok: false, code: "INVALID_DOCUMENT" });
    },
  );

  it.each(["library-duplicate-song-id.json", "library-invalid-manifest-path.json"])(
    "rejects cross-field-only library %s only at runtime",
    async (name) => {
      const document = await json(`fixtures/protocol-v1/invalid/${name}`);
      expect(libraryValidator(document)).toBe(true);
      expect(validateLibrary(document)).toMatchObject({ ok: false, code: "INVALID_DOCUMENT" });
    },
  );
});

const base = await json("fixtures/protocol-v1/valid/manifest-v1.json") as Record<string, unknown>;

describe("pan split schema and runtime validator alignment", () => {
  const four = ["target", "backing", "left", "right"];

  function stem(role: string, path = role === "target" ? "guitar.mp3" : `guitar.${role}.mp3`): Record<string, unknown> {
    return { role, path, content_type: "audio/mpeg", bytes: 24, sha256: "0".repeat(64) };
  }

  function withGuitar(panSplit: unknown, stems: Array<Record<string, unknown>>): unknown {
    const instrument: Record<string, unknown> = { target: "guitar", label: "Guitar", stems };
    if (panSplit !== undefined) instrument.pan_split = panSplit;
    return { ...base, schema_version: "1.1", instruments: [instrument] };
  }

  it("accepts the pan split fixture in both layers", async () => {
    const document = await json("fixtures/protocol-v1/valid/manifest-v1-pan-split.json");
    expect(manifestValidator(document)).toBe(true);
    expect(validateManifest(document).ok).toBe(true);
  });

  it.each<[string, unknown]>([
    ["left_right with four stems", withGuitar("left_right", four.map((role) => stem(role)))],
    ["left_right with four stems in another order", withGuitar("left_right", ["right", "left", "backing", "target"].map((role) => stem(role)))],
    ["left_right with two stems", withGuitar("left_right", [stem("target"), stem("backing")])],
    ["single with two stems", withGuitar("single", [stem("target"), stem("backing")])],
    ["no pan_split with two stems", withGuitar(undefined, [stem("target"), stem("backing")])],
  ])("accepts %s in both layers", (_name, document) => {
    expect(manifestValidator(document)).toBe(true);
    expect(validateManifest(document).ok).toBe(true);
  });

  it.each<[string, unknown]>([
    ["four stems without pan_split", withGuitar(undefined, four.map((role) => stem(role)))],
    ["four stems with single", withGuitar("single", four.map((role) => stem(role)))],
    ["left only with three stems", withGuitar("left_right", [stem("target"), stem("backing"), stem("left")])],
    ["right only with three stems", withGuitar("left_right", [stem("target"), stem("backing"), stem("right")])],
    ["duplicated left", withGuitar("left_right", [stem("target"), stem("backing"), stem("left"), stem("left")])],
    ["duplicated target", withGuitar("left_right", [stem("target"), stem("target"), stem("left"), stem("right")])],
    ["five stems", withGuitar("left_right", [...four.map((role) => stem(role)), stem("left")])],
    ["one stem", withGuitar("left_right", [stem("target")])],
    ["left and right without target and backing", withGuitar("left_right", [stem("left"), stem("right")])],
    ["target and left without backing", withGuitar("left_right", [stem("target"), stem("left")])],
    ["unknown pan_split value", withGuitar("center", [stem("target"), stem("backing")])],
    ["null pan_split", withGuitar(null, [stem("target"), stem("backing")])],
    ["numeric pan_split", withGuitar(1, [stem("target"), stem("backing")])],
    ["unknown stem role", withGuitar("left_right", [stem("target"), stem("backing"), stem("left"), stem("center")])],
  ])("rejects %s in both layers", (_name, document) => {
    expect(manifestValidator(document)).toBe(false);
    expect(validateManifest(document)).toMatchObject({ ok: false, code: "INVALID_DOCUMENT" });
  });

  // The target-to-path correspondence is a cross-field rule that only the Worker enforces.
  it.each<[string, unknown]>([
    ["left path for another target", withGuitar("left_right", [stem("target"), stem("backing"), stem("left", "bass.left.mp3"), stem("right")])],
    ["right path for another target", withGuitar("left_right", [stem("target"), stem("backing"), stem("left"), stem("right", "bass.right.mp3")])],
    ["swapped left and right paths", withGuitar("left_right", [stem("target"), stem("backing"), stem("left", "guitar.right.mp3"), stem("right", "guitar.left.mp3")])],
    ["left path using the backing asset", withGuitar("left_right", [stem("target"), stem("backing"), stem("left", "guitar.backing.mp3"), stem("right")])],
  ])("rejects cross-field-only %s only at runtime", (_name, document) => {
    expect(manifestValidator(document)).toBe(true);
    expect(validateManifest(document)).toMatchObject({ ok: false, code: "INVALID_DOCUMENT" });
  });
});
