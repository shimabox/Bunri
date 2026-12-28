import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildFixtureObjects, parseSeedArgs, runSeed } from "../../scripts/seed-fixture-auth";

const read = (url: URL) => readFile(url, "utf8");

describe("fixture auth seed tool", () => {
  it("defaults to local and guards every remote option", () => {
    expect(parseSeedArgs([])).toEqual({ remote: false });
    expect(parseSeedArgs(["--local"])).toEqual({ remote: false });
    expect(parseSeedArgs(["--remote", "--bucket", "disposable-bucket", "--i-understand-this-overwrites-auth"])).toEqual({ remote: true, bucket: "disposable-bucket" });
    expect(() => parseSeedArgs(["--remote"])).toThrow();
    expect(() => parseSeedArgs(["--remote", "--bucket", "x"])).toThrow();
  });

  it("builds deterministic canonical auth and throttle bytes", async () => {
    const fixture = await buildFixtureObjects(read);
    expect(fixture.auth.endsWith("\n")).toBe(true);
    expect(fixture.auth).toContain('"password_mac":{"algorithm":"HMAC-SHA256","digest":"P9riTKMqvxIl42oLN2W3GWHSwm_wpNI5R9uMEVDF6TQ"}');
    expect(fixture.throttle).toBe('{"failures":0,"not_before":null,"updated_at":"2026-08-29T00:00:00.000Z","version":1}\n');
  });

  it("keeps seeding the first vector when the fixture lists more than one", async () => {
    const vector = JSON.parse(await read(new URL("../../fixtures/auth-v1/vectors.json", import.meta.url)));
    expect(vector.vectors.length).toBeGreaterThan(1);
    expect(await buildFixtureObjects(read)).toEqual({
      auth: '{"kdf":{"dk_len":32,"iterations":600000,"name":"PBKDF2-HMAC-SHA256","salt":"AAECAwQFBgcICQoLDA0ODw"},"password_mac":{"algorithm":"HMAC-SHA256","digest":"P9riTKMqvxIl42oLN2W3GWHSwm_wpNI5R9uMEVDF6TQ"},"schema_version":1,"session_generation":1,"setup_complete":true,"upload_token_hash":{"algorithm":"SHA-256","digest":"9F3IKnUj0Ul0zqBQ4wKOi_BqjuhVqdYwNOu0-57MIwU"}}\n',
      throttle: '{"failures":0,"not_before":null,"updated_at":"2026-08-29T00:00:00.000Z","version":1}\n',
      pepper: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8",
      sessionKey: "YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8",
      uploadToken: "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8",
    });
  });

  it("uses only local object puts by default and prints public warnings", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const output: string[] = [];
    await runSeed([], {
      command: async (args, stdin) => { calls.push({ args, stdin }); return { code: 0, stdout: "", stderr: "" }; },
      read,
      output: (message) => output.push(message),
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.args.includes("--local") && !call.args.includes("--remote"))).toBe(true);
    expect(calls.every((call) => call.stdin?.endsWith("\n"))).toBe(true);
    expect(output.join("\n")).toContain("本番ではこれらの値を決して使用しないでください");
    expect(output.join("\n")).toContain("PASSWORD_PEPPER=");
  });

  it("refuses to overwrite completed remote auth", async () => {
    const fixture = await buildFixtureObjects(read);
    await expect(runSeed(["--remote", "--bucket", "disposable-bucket", "--i-understand-this-overwrites-auth"], {
      command: async () => ({ code: 0, stdout: fixture.auth, stderr: "" }),
      read,
      output: () => undefined,
    })).rejects.toThrow(/設定済み/);
  });
});
