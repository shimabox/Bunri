import { describe, expect, it } from "vitest";
import library from "../../fixtures/protocol-v1/valid/library-v1.json";
import manifest from "../../fixtures/protocol-v1/valid/manifest-v1.json";
import unknown from "../../fixtures/protocol-v1/valid/manifest-v1-unknown-fields.json";
import panSplit from "../../fixtures/protocol-v1/valid/manifest-v1-pan-split.json";
import badMajor from "../../fixtures/protocol-v1/invalid/manifest-bad-major.json";
import { stableJson } from "../../src/protocol/stable-json";
import { validateLibrary, validateManifest } from "../../src/protocol/validate";

describe("protocol runtime validation", () => {
  it("accepts valid documents in the Workers runtime", () => {
    expect(validateManifest(manifest).ok).toBe(true);
    expect(validateLibrary(library).ok).toBe(true);
  });

  it("classifies an unsupported major separately", () => {
    expect(validateManifest(badMajor)).toMatchObject({ ok: false, code: "UNSUPPORTED_SCHEMA_MAJOR" });
  });

  it("preserves nested unknown fields while canonicalizing", () => {
    const result = validateManifest(unknown);
    expect(result.ok).toBe(true);
    expect(stableJson(result.value)).toContain('"future_asset":"kept"');
    expect(stableJson(result.value).endsWith("\n")).toBe(true);
  });

  it("accepts and canonicalizes pan split instruments in the Workers runtime", () => {
    const result = validateManifest(panSplit, "0123456789ab");
    expect(result.ok).toBe(true);
    expect(stableJson(result.value)).toBe(stableJson(panSplit));
    expect(result.value?.instruments.map((instrument) => instrument.stems.length)).toEqual([4, 2, 2]);
  });

  it("rejects a route song id mismatch", () => {
    expect(validateManifest(manifest, "ffffffffffff")).toMatchObject({ ok: false, code: "INVALID_DOCUMENT" });
  });
});
