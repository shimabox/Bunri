import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const vector = JSON.parse(await readFile(new URL("../../fixtures/auth-v1/vectors.json", import.meta.url), "utf8"));
const decode = (value: string) => Buffer.from(value, "base64url");

describe("authentication vector", () => {
  it("lists the login vector first and the password reset vector second", () => {
    expect(vector.vectors.map((item: { name: string }) => item.name)).toEqual([
      "ascii-password-sequential-bytes",
      "ascii-password-reset-new-salt",
    ]);
    expect(vector.vectors[1].password).toBe("bunri-pocket-reset-passphrase");
    expect([...decode(vector.vectors[1].salt)]).toEqual(Array.from({ length: 16 }, (_, index) => 0x10 + index));
    expect(vector.vectors[1].salt).toBe("EBESExQVFhcYGRobHB0eHw");
    expect(vector.vectors[1].pepper).toBe(vector.vectors[0].pepper);
  });

  it.each(vector.vectors as Array<{ name: string; password: string; salt: string; iterations: number; dk_len: number; derived_key: string; pepper: string; password_mac: string }>)(
    "fixes password derivation and peppered MAC for $name",
    (item) => {
      expect(item.iterations).toBe(600000);
      expect(item.dk_len).toBe(32);
      const derived = pbkdf2Sync(item.password, decode(item.salt), item.iterations, item.dk_len, "sha256");
      expect(Buffer.from(derived).toString("base64url")).toBe(item.derived_key);
      expect(createHmac("sha256", decode(item.pepper)).update(derived).digest("base64url")).toBe(item.password_mac);
    },
  );

  it("fixes the public local upload token hash and secret lengths", () => {
    const fixture = vector.fixture_environment;
    expect(decode(fixture.upload_token)).toHaveLength(32);
    expect(createHash("sha256").update(fixture.upload_token).digest("base64url")).toBe(fixture.upload_token_hash);
    expect(decode(fixture.session_hmac_key)).toHaveLength(32);
  });
});
