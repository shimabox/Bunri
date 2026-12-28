import { describe, expect, it } from "vitest";
import { mediaKey, manifestKey } from "../../src/protocol/keys";
import { ERROR_STATUS, errorResponse, methodNotAllowed } from "../../src/http/errors";
import { parseRange } from "../../src/http/range";

describe("key and HTTP helper validation", () => {
  it("builds only canonical public keys", () => {
    expect(manifestKey("0123456789ab")).toBe("tracks/0123456789ab/manifest.json");
    expect(mediaKey("0123456789ab", "guitar.mp3")).toBe("tracks/0123456789ab/guitar.mp3");
    expect(mediaKey("0123456789ab", "guitar.backing.mp3")).toBe("tracks/0123456789ab/guitar.backing.mp3");
    expect(mediaKey("0123456789ab", "original.mp3")).toBe("tracks/0123456789ab/original.mp3");
  });

  it.each(["../original.mp3", "_system/auth.json", "original.backing.mp3", "voice.wav", "Guitar.mp3"])(
    "rejects noncanonical asset %s",
    (asset) => expect(mediaKey("0123456789ab", asset)).toBeUndefined(),
  );

  it.each(["guitar.left.mp3", "guitar.right.mp3", "left.mp3", "left.backing.mp3", "left.left.mp3", "right.right.mp3"])(
    "accepts pan split asset %s",
    (asset) => expect(mediaKey("0123456789ab", asset)).toBe(`tracks/0123456789ab/${asset}`),
  );

  it.each([
    "guitar.center.mp3",
    "guitar.left.backing.mp3",
    "guitar.backing.left.mp3",
    "guitar.left.right.mp3",
    "original.left.mp3",
    "original.right.mp3",
    "Guitar.left.mp3",
    "guitar.LEFT.mp3",
    "guitar.left.MP3",
    "../guitar.left.mp3",
    "guitar/left.mp3",
    "guitar\\left.mp3",
    "guitar..left.mp3",
    ".left.mp3",
    "guitar.left",
  ])("rejects noncanonical pan split asset %s", (asset) => expect(mediaKey("0123456789ab", asset)).toBeUndefined());

  it("parses closed, open, and suffix byte ranges", () => {
    expect(parseRange("bytes=1-3", 10)).toEqual({ offset: 1, length: 3 });
    expect(parseRange("bytes=8-", 10)).toEqual({ offset: 8, length: 2 });
    expect(parseRange("bytes=-20", 10)).toEqual({ offset: 0, length: 10 });
    expect(parseRange("bytes=10-", 10)).toBeUndefined();
    expect(parseRange("bytes=1-2,4-5", 10)).toBeUndefined();
  });

  it("only exposes fixed error codes and special response contracts", async () => {
    expect(Object.keys(ERROR_STATUS)).toHaveLength(21);
    expect(await errorResponse("NOT_FOUND").json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect((await errorResponse("RANGE_NOT_SATISFIABLE").text())).toBe("");
    expect(methodNotAllowed(["GET"]).headers.get("Allow")).toBe("GET");
    expect(await errorResponse("UNSUPPORTED_SCHEMA_MAJOR").json()).toMatchObject({ error: { supported_schema_major: 1 } });
  });
});
