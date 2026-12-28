import { describe, expect, it } from "vitest";
import { stableJson } from "../../src/protocol/stable-json";

describe("stableJson", () => {
  it("serializes an empty object with one trailing newline", () => {
    expect(stableJson({})).toBe("{}\n");
  });

  it("sorts object keys recursively and preserves array order", () => {
    expect(stableJson({ z: { b: 1, a: 2 }, a: [{ y: 1, x: 2 }] })).toBe(
      '{"a":[{"x":2,"y":1}],"z":{"a":2,"b":1}}\n',
    );
  });

  it("enumerates integer-like keys numerically before other string keys", () => {
    expect(stableJson({ z: true, "10": "ten", "2": "two", a: true })).toBe(
      '{"2":"two","10":"ten","a":true,"z":true}\n',
    );
  });
});
