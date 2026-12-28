import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { GOLDEN_DIRECTORY, stableJsonGoldens } from "../../scripts/lib/stable-json-golden";

const goldens = await stableJsonGoldens();

// 同じファイルを、Bunri 側の tests/test_pocket_protocol.py も読む。
describe("stable JSON goldens shared with Bunri", () => {
  it.each(goldens)("reproduces $file byte for byte", async ({ file, expected }) => {
    const golden = await readFile(new URL(file, GOLDEN_DIRECTORY));
    expect(new Uint8Array(golden)).toEqual(expected);
  });

  it("covers every golden in the directory, and the documented ones at least", async () => {
    const files = (await readdir(GOLDEN_DIRECTORY)).filter((name) => name.endsWith(".stable.json")).sort();
    expect(goldens.map(({ file }) => file).sort()).toEqual(files);
    expect(files).toEqual(expect.arrayContaining([
      "library-v1", "lone-surrogates", "manifest-v1", "non-finite", "number-forms", "unicode-keys-nested",
    ].map((name) => `${name}.stable.json`)));
  });
});
