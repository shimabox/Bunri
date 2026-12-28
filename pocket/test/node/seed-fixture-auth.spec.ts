import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFixtureObjects, createNewFile, parseSeedArgs, runSeed, type SeedDependencies } from "../../scripts/seed-fixture-auth";

const read = (url: URL) => readFile(url, "utf8");
/** --write-dev-vars を付けないときは、.dev.vars を見もしない。 */
const devVarsUntouched = {
  devVarsExists: async (): Promise<boolean> => { throw new Error("unexpected"); },
  createDevVars: async (): Promise<void> => { throw new Error("unexpected"); },
};

describe("fixture auth seed tool", () => {
  it("defaults to local and guards every remote option", () => {
    expect(parseSeedArgs([])).toEqual({ remote: false });
    expect(parseSeedArgs(["--local"])).toEqual({ remote: false });
    expect(parseSeedArgs(["--remote", "--bucket", "disposable-bucket", "--i-understand-this-overwrites-auth"])).toEqual({ remote: true, bucket: "disposable-bucket" });
    expect(() => parseSeedArgs(["--remote"])).toThrow();
    expect(() => parseSeedArgs(["--remote", "--bucket", "x"])).toThrow();
    expect(parseSeedArgs(["--local", "--write-dev-vars"])).toEqual({ remote: false, writeDevVars: true });
    for (const args of [
      ["--write-dev-vars"],
      ["--remote", "--write-dev-vars"],
      ["--local", "--write-dev-vars", "--remote"],
      ["--remote", "--bucket", "disposable-bucket", "--i-understand-this-overwrites-auth", "--write-dev-vars"],
    ]) expect(() => parseSeedArgs(args)).toThrow("--local --write-dev-vars");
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
      ...devVarsUntouched,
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
      ...devVarsUntouched,
      output: () => undefined,
    })).rejects.toThrow(/設定済み/);
  });
});

describe("--write-dev-vars", () => {
  const AUTH = "_system/auth.json";
  const THROTTLE = "_system/login_throttle.json";
  const ARGS = ["--local", "--write-dev-vars"];
  const missing = { code: 1, stdout: "", stderr: "✘ [ERROR] The specified key does not exist.\n" };

  /** wrangler と手元のファイルの代わり。objects はローカルの R2 の中身。 */
  function local(objects: Record<string, string> = {}) {
    const state = { objects: { ...objects }, devVars: undefined as string | undefined, calls: [] as string[][], output: [] as string[] };
    const dependencies: SeedDependencies = {
      command: async (args, stdin) => {
        state.calls.push(args);
        expect(args.slice(0, 2)).toEqual(["r2", "object"]);
        expect(args).toContain("--local");
        expect(args).not.toContain("--remote");
        const key = args[3]!.replace(/^bunri-pocket\//, "");
        if (args[2] === "put") {
          state.objects[key] = stdin!;
          return { code: 0, stdout: "", stderr: "" };
        }
        expect(args[2]).toBe("get");
        const content = state.objects[key];
        return content === undefined ? missing : { code: 0, stdout: content, stderr: "" };
      },
      read,
      devVarsExists: async () => state.devVars !== undefined,
      createDevVars: async (content) => {
        if (state.devVars !== undefined) throw new Error("exists");
        state.devVars = content;
      },
      output: (message) => { state.output.push(message); },
    };
    return { state, dependencies };
  }
  const puts = (calls: string[][]) => calls.filter((args) => args[2] === "put");

  it("seeds an empty local bucket, then writes the public fixture values", async () => {
    const fixture = await buildFixtureObjects(read);
    const { state, dependencies } = local();
    await runSeed(ARGS, dependencies);
    expect(state.objects).toEqual({ [AUTH]: fixture.auth, [THROTTLE]: fixture.throttle });
    const lines = state.devVars!.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(lines).toEqual([
      "SETUP_TOKEN_HASH=HZYAzRqymAVzDuOlP_WRf8SVQimYG1j547UlGGpS4P4",
      `PASSWORD_PEPPER=${fixture.pepper}`,
      `SESSION_HMAC_KEY=${fixture.sessionKey}`,
    ]);
    // テストの設定と違う値になっていないこと。
    const config = await read(new URL("../../vitest.config.ts", import.meta.url));
    for (const line of lines) expect(config).toContain(line.replace("=", ': "'));
  });

  it.each([
    ["auth.json differs", { [AUTH]: "own\n" }, [AUTH]],
    ["only login_throttle.json exists and differs", { [THROTTLE]: "own\n" }, [THROTTLE]],
    ["both differ", { [AUTH]: "own\n", [THROTTLE]: "own\n" }, [AUTH, THROTTLE]],
  ])("writes nothing when %s", async (_label, objects, named) => {
    const { state, dependencies } = local(objects as Record<string, string>);
    const error = await runSeed(ARGS, dependencies).then(() => undefined, (reason: Error) => reason);
    for (const key of named) expect(error?.message).toContain(key);
    expect(error?.message).toContain("npm run seed:fixture");
    expect(error?.message).toContain("pocket/.wrangler/");
    expect(error?.message).not.toContain("own");
    expect(state.objects).toEqual(objects);
    expect(puts(state.calls)).toEqual([]);
    expect(state.devVars).toBeUndefined();
  });

  it("writes nothing when one object matches the fixture and the other differs", async () => {
    const fixture = await buildFixtureObjects(read);
    for (const objects of [{ [AUTH]: fixture.auth, [THROTTLE]: "own\n" }, { [AUTH]: "own\n", [THROTTLE]: fixture.throttle }]) {
      const { state, dependencies } = local(objects);
      await expect(runSeed(ARGS, dependencies)).rejects.toThrow("fixture と違う");
      expect(state.objects).toEqual(objects);
      expect(state.devVars).toBeUndefined();
    }
  });

  it("puts only the objects that are missing, not those already the same as the fixture", async () => {
    const fixture = await buildFixtureObjects(read);
    const both = { [AUTH]: fixture.auth, [THROTTLE]: fixture.throttle };
    const cases: Array<[Record<string, string>, string[]]> = [
      [{}, [THROTTLE, AUTH]],
      [{ [AUTH]: fixture.auth }, [THROTTLE]],
      [{ [THROTTLE]: fixture.throttle }, [AUTH]],
      [both, []],
    ];
    for (const [objects, written] of cases) {
      const { state, dependencies } = local(objects);
      await runSeed(ARGS, dependencies);
      expect(puts(state.calls).map((args) => args[3])).toEqual(written.map((key) => `bunri-pocket/${key}`));
      expect(state.objects).toEqual(both);
      expect(state.devVars).toContain("PASSWORD_PEPPER=");
    }
  });

  it.each([AUTH, THROTTLE])("writes nothing when it cannot tell whether %s exists", async (key) => {
    const { state, dependencies } = local();
    const command: SeedDependencies["command"] = async (args, stdin) => {
      const result = await dependencies.command(args, stdin);
      return args[2] === "get" && args[3]!.endsWith(key) ? { code: 1, stdout: "", stderr: "✘ [ERROR] database is locked\n" } : result;
    };
    await expect(runSeed(ARGS, { ...dependencies, command })).rejects.toThrow(`${key} の状態を確認できない`);
    expect(state.objects).toEqual({});
    expect(state.devVars).toBeUndefined();
  });

  it.each([AUTH, THROTTLE])("leaves .dev.vars out when seeding %s fails, and finishes when run again", async (key) => {
    const { state, dependencies } = local();
    const command: SeedDependencies["command"] = async (args, stdin) => {
      if (args[2] === "put" && args[3]!.endsWith(key)) return { code: 1, stdout: "", stderr: "failed" };
      return dependencies.command(args, stdin);
    };
    await expect(runSeed(ARGS, { ...dependencies, command })).rejects.toThrow("seed コマンドに失敗しました");
    expect(state.devVars).toBeUndefined();

    await runSeed(ARGS, dependencies);
    const fixture = await buildFixtureObjects(read);
    expect(state.objects).toEqual({ [AUTH]: fixture.auth, [THROTTLE]: fixture.throttle });
    expect(state.devVars).toContain("PASSWORD_PEPPER=");
  });

  it("writes nothing when .dev.vars exists", async () => {
    const { state, dependencies } = local();
    state.devVars = "own\n";
    await expect(runSeed(ARGS, dependencies)).rejects.toThrow("既にある");
    expect(state).toMatchObject({ objects: {}, devVars: "own\n", calls: [] });
  });

  it("without the flag, seeds over a different local state and leaves .dev.vars alone", async () => {
    const fixture = await buildFixtureObjects(read);
    const { state, dependencies } = local({ [AUTH]: "own\n", [THROTTLE]: "own\n" });
    await runSeed([], { ...dependencies, ...devVarsUntouched });
    expect(state.objects).toEqual({ [AUTH]: fixture.auth, [THROTTLE]: fixture.throttle });
    expect(puts(state.calls)).toHaveLength(state.calls.length);
  });

  it("creates the file only when nothing is there, not even a dangling link", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bunri-pocket-seed-"));
    try {
      const path = join(directory, ".dev.vars");
      await createNewFile(pathToFileURL(path), "new\n");
      expect(await readFile(path, "utf8")).toBe("new\n");
      await writeFile(path, "own\n");
      await expect(createNewFile(pathToFileURL(path), "new\n")).rejects.toThrow("上書きしません");
      expect(await readFile(path, "utf8")).toBe("own\n");
      await rm(path);
      await symlink("elsewhere", path);
      await expect(createNewFile(pathToFileURL(path), "new\n")).rejects.toThrow("上書きしません");
      await expect(readFile(join(directory, "elsewhere"))).rejects.toThrow("ENOENT");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
