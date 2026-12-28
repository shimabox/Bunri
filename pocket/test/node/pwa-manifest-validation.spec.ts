import { readFile } from "node:fs/promises";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { buildTrackOptions, isManifest, panSplitStatus } from "../../public/library.js";
import { validateManifest } from "../../src/protocol/validate";

const root = new URL("../../", import.meta.url);
const ajv = new Ajv({ allErrors: true, strict: true });
addFormats(ajv);
const manifestValidator = ajv.compile(
  JSON.parse(await readFile(new URL("schemas/manifest-v1.schema.json", root), "utf8")),
);

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(new URL(path, root), "utf8"));
}

const base = await json("fixtures/protocol-v1/valid/manifest-v1.json");
const roles = ["target", "backing", "left", "right"] as const;
type Role = (typeof roles)[number];
const absent = Symbol("absent");

function stem(role: string) {
  return { role, path: role === "target" ? "guitar.mp3" : `guitar.${role}.mp3`, content_type: "audio/mpeg", bytes: 24, sha256: "0".repeat(64) };
}

function withGuitar(panSplit: unknown, stemRoles: readonly string[]) {
  const instrument: Record<string, unknown> = { target: "guitar", label: "ギター", stems: stemRoles.map(stem) };
  if (panSplit !== absent) instrument.pan_split = panSplit;
  return { ...base, schema_version: "1.1", instruments: [instrument] };
}

function verdicts(document: unknown) {
  return { worker: validateManifest(document).ok, schema: manifestValidator(document), pwa: isManifest(document) };
}

describe("PWA manifest validation agrees with the Worker and JSON Schema", () => {
  it.each([
    "fixtures/protocol-v1/valid/manifest-v1.json",
    "fixtures/protocol-v1/valid/manifest-v1-no-original.json",
    "fixtures/protocol-v1/valid/manifest-v1-unknown-fields.json",
    "fixtures/protocol-v1/valid/manifest-v1-pan-split.json",
  ])("accepts valid fixture %s in all three layers", async (path) => {
    expect(verdicts(await json(path))).toEqual({ worker: true, schema: true, pwa: true });
  });

  it.each<[string, unknown, readonly Role[]]>([
    ["two stems without pan_split", absent, ["target", "backing"]],
    ["four stems with left_right", "left_right", ["target", "backing", "left", "right"]],
    ["four stems with left_right in another order", "left_right", ["right", "left", "backing", "target"]],
    ["two stems with single", "single", ["target", "backing"]],
    ["two stems with left_right", "left_right", ["target", "backing"]],
  ])("accepts %s in all three layers", (_name, panSplit, stemRoles) => {
    expect(verdicts(withGuitar(panSplit, stemRoles))).toEqual({ worker: true, schema: true, pwa: true });
  });

  it.each<[string, unknown, readonly string[]]>([
    ["left without right", "left_right", ["target", "backing", "left"]],
    ["right without left", "left_right", ["target", "backing", "right"]],
    ["duplicated left", "left_right", ["target", "backing", "left", "left"]],
    ["duplicated target", "left_right", ["target", "target", "left", "right"]],
    ["left and right with single", "single", ["target", "backing", "left", "right"]],
    ["left and right without pan_split", absent, ["target", "backing", "left", "right"]],
    ["unknown pan_split", "center", ["target", "backing"]],
    ["null pan_split", null, ["target", "backing"]],
    ["numeric pan_split", 1, ["target", "backing"]],
    ["one stem", "left_right", ["target"]],
    ["five stems", "left_right", ["target", "backing", "left", "right", "left"]],
    ["left and right without target and backing", "left_right", ["left", "right"]],
    ["target and left without backing", "left_right", ["target", "left"]],
  ])("rejects %s in all three layers", (_name, panSplit, stemRoles) => {
    expect(verdicts(withGuitar(panSplit, stemRoles))).toEqual({ worker: false, schema: false, pwa: false });
  });

  it("agrees on every combination of up to five stem roles and pan_split values", () => {
    const panSplits = [absent, "left_right", "single", "center", null, 1];
    for (let count = 0; count <= 5; count++) {
      for (let mask = 0; mask < 4 ** count; mask++) {
        const stemRoles = Array.from({ length: count }, (_, index) => roles[Math.floor(mask / 4 ** index) % 4]!);
        for (const panSplit of panSplits) {
          const document = withGuitar(panSplit, stemRoles);
          const unique = new Set(stemRoles);
          const expected = (panSplit === absent || panSplit === "left_right" || panSplit === "single")
            && unique.size === count && unique.has("target") && unique.has("backing")
            && (count === 2 || (count === 4 && panSplit === "left_right"));
          const label = JSON.stringify({ panSplit: panSplit === absent ? "(absent)" : panSplit, stemRoles });
          expect(verdicts(document), label).toEqual({ worker: expected, schema: expected, pwa: expected });
        }
      }
    }
  });

  it("offers selectable L/R tracks only for instruments whose status is available", () => {
    for (const [panSplit, stemRoles] of [
      ["left_right", ["target", "backing", "left", "right"]],
      ["left_right", ["target", "backing"]],
      ["single", ["target", "backing"]],
      [absent, ["target", "backing"]],
    ] as const) {
      const document = withGuitar(panSplit, stemRoles);
      if (!isManifest(document)) throw new Error("expected a valid manifest");
      const hasChannels = buildTrackOptions(document).some(({ kind }) => kind === "left" || kind === "right");
      expect(hasChannels).toBe(panSplitStatus(document.instruments[0]!).state === "available");
    }
  });
});
