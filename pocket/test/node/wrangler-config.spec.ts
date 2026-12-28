import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("wrangler configuration", () => {
  it("keeps per-version preview URLs disabled so older code cannot reach production bindings", async () => {
    const config = JSON.parse(await readFile(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
    expect(config.preview_urls).toBe(false);
  });
});
