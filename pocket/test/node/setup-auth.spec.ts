import { describe, expect, it } from "vitest";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseSetupArgs, readHidden, runSetup, type CommandResult, type HiddenInputTty } from "../../scripts/setup-auth";

describe("setup auth tool", () => {
  it("implements remote security-object creation only through an R2 non-existence condition", async () => {
    const helper = await readFile(new URL("../../scripts/conditional-r2-create.ts", import.meta.url), "utf8");
    const setup = await readFile(new URL("../../scripts/setup-auth.ts", import.meta.url), "utf8");
    expect(helper).toContain('onlyIf: { etagDoesNotMatch: "*" }');
    expect(helper).toContain('r2_buckets: [{ binding: "BUCKET", bucket_name: bucket, remote: true }]');
    expect(helper).toMatch(/for \(;;\) \{[\s\S]*fetch\(`http:\/\/127\.0\.0\.1:\$\{port\}\/ready`[\s\S]*\n  \}\n  return fetch\(`http:\/\/127\.0\.0\.1:\$\{port\}\/create`/);
    expect(setup).not.toMatch(/"r2", "object", "put", `\$\{bucket\}\/_(?:system|security)\/auth\.json/);
  });

  it("validates explicit remote bucket arguments", () => {
    expect(parseSetupArgs(["--bucket", "my-pocket-bucket"])).toEqual({ bucket: "my-pocket-bucket" });
    expect(() => parseSetupArgs([])).toThrow();
    expect(() => parseSetupArgs(["--bucket", "INVALID"])).toThrow();
  });

  it("claims auth before writing secrets, using stdin, then displays the token once", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const conditionalCalls: Array<{ bucket: string; key: string; body: string }> = [];
    const mutationOrder: string[] = [];
    const output: string[] = [];
    const random = [sequence(0, 16), sequence(32, 32), sequence(96, 32), sequence(64, 32)];
    await runSetup(["--bucket", "test-bucket"], {
      async command(args, stdin): Promise<CommandResult> {
        calls.push({ args, stdin });
        if (args[0] === "secret") mutationOrder.push(args.at(-1)!);
        if (args[0] === "r2" && args[2] === "get") return { code: 1, stdout: "", stderr: "Object not found" };
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("bunri-pocket-test-passphrase", "bunri-pocket-test-passphrase"),
      random: () => random.shift()!,
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async (bucket, key, body) => { conditionalCalls.push({ bucket, key, body }); mutationOrder.push(key); return "created"; },
    });
    const mutating = calls.filter((call) => ["put", "secret"].includes(call.args[0]!) || call.args[2] === "put");
    expect(mutating.map((call) => call.args.at(-1))).toEqual(["PASSWORD_PEPPER", "SESSION_HMAC_KEY"]);
    expect(conditionalCalls.map((call) => call.key)).toEqual(["_system/login_throttle.json", "_system/auth.json"]);
    expect(conditionalCalls.every((call) => call.bucket === "test-bucket")).toBe(true);
    expect(mutationOrder).toEqual(["_system/login_throttle.json", "_system/auth.json", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"]);
    expect(calls.every((call) => !call.args.join(" ").includes("ICEiIyQl"))).toBe(true);
    expect(conditionalCalls.find((call) => call.key === "_system/auth.json")?.body).toContain("P9riTKMqvxIl42oLN2W3GWHSwm_wpNI5R9uMEVDF6TQ");
    expect(output.filter((line) => line === "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8")).toHaveLength(1);
  });

  it("re-prompts short or mismatched passwords without outputting them", async () => {
    const output: string[] = [];
    const values = ["short", "short", "long-enough-first", "long-enough-other", "correct-long-password", "correct-long-password"];
    await runSetup(["--bucket", "test-bucket"], {
      command: async (args) => args[2] === "get" ? { code: 1, stdout: "", stderr: "not found" } : { code: 0, stdout: "", stderr: "" },
      prompt: async () => values.shift()!,
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async () => "created",
    });
    expect(output.join(" ")).not.toContain("correct-long-password");
    expect(output.some((line) => line.includes("12 Unicode コードポイント以上"))).toBe(true);
    expect(output.some((line) => line.includes("一致しません"))).toBe(true);
  });

  it("refuses completed auth before prompting and withholds token after failure", async () => {
    let prompted = false;
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => args[2] === "get" ? { code: 0, stdout: '{"setup_complete":true}', stderr: "" } : { code: 0, stdout: "", stderr: "" },
      prompt: async () => { prompted = true; return "never-used-password"; },
      random: (length) => new Uint8Array(length),
      now: () => new Date(),
      output: () => undefined,
      createIfAbsent: async () => "created",
    })).rejects.toThrow(/設定済み/);
    expect(prompted).toBe(false);
  });

  it("refuses corrupt throttle state before prompting", async () => {
    let prompted = false;
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json"))) return { code: 1, stdout: "", stderr: "not found" };
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json"))) return { code: 0, stdout: "not json", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: async () => { prompted = true; return "never-used-password"; },
      random: (length) => new Uint8Array(length),
      now: () => new Date(),
      output: () => undefined,
      createIfAbsent: async () => "created",
    })).rejects.toThrow(/throttle オブジェクトが破損/);
    expect(prompted).toBe(false);
  });

  it("does not touch secrets or reveal the upload token when another setup wins auth creation", async () => {
    const output: string[] = [];
    const secrets: string[] = [];
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args[0] === "secret") secrets.push(args.at(-1)!);
        return args[2] === "get" ? { code: 1, stdout: "", stderr: "not found" } : { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async (_bucket, key) => key.endsWith("auth.json") ? "exists" : "created",
    })).rejects.toThrow(/別のセットアップ/);
    expect(output).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(secrets).toEqual([]);
  });

  it("continues as the winner when its successful auth creation response is lost", async () => {
    let authBody: string | undefined;
    let authReads = 0;
    let authAttempts = 0;
    const secrets: string[] = [];
    const output: string[] = [];
    await runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json")) && args[2] === "get") {
          authReads += 1;
          return authReads === 1
            ? { code: 1, stdout: "", stderr: "not found" }
            : { code: 0, stdout: authBody!, stderr: "" };
        }
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json")) && args[2] === "get") {
          return { code: 0, stdout: JSON.stringify({ version: 1, failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z" }), stderr: "" };
        }
        if (args[0] === "secret") secrets.push(args.at(-1)!);
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async (_bucket, key, body) => {
        expect(key).toBe("_system/auth.json");
        authAttempts += 1;
        authBody = body;
        if (authAttempts === 1) throw new Error("response lost");
        return "exists";
      },
    });
    expect(authAttempts).toBe(2);
    expect(authReads).toBe(2);
    expect(secrets).toEqual(["PASSWORD_PEPPER", "SESSION_HMAC_KEY"]);
    expect(output).toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  });

  it("leaves secrets and R2 unchanged when an indeterminate auth result belongs to another setup", async () => {
    let attemptedAuthBody: string | undefined;
    let authReads = 0;
    let authAttempts = 0;
    const mutations: string[] = [];
    const output: string[] = [];
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json")) && args[2] === "get") {
          authReads += 1;
          return authReads === 1
            ? { code: 1, stdout: "", stderr: "not found" }
            : { code: 0, stdout: attemptedAuthBody!.trimEnd(), stderr: "" };
        }
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json")) && args[2] === "get") {
          return { code: 0, stdout: JSON.stringify({ version: 1, failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z" }), stderr: "" };
        }
        if (args[0] === "secret" || (args[0] === "r2" && args[2] === "delete")) mutations.push(args.join(" "));
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async (_bucket, key, body) => {
        expect(key).toBe("_system/auth.json");
        authAttempts += 1;
        attemptedAuthBody = body;
        if (authAttempts === 1) throw new Error("response lost");
        return "exists";
      },
    })).rejects.toThrow(/別のセットアップ/);
    expect(authAttempts).toBe(2);
    expect(authReads).toBe(2);
    expect(mutations).toEqual([]);
    expect(output).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  });

  it("stops without guessing when it cannot read auth after an indeterminate result", async () => {
    let authReads = 0;
    let authAttempts = 0;
    const mutations: string[] = [];
    const output: string[] = [];
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json")) && args[2] === "get") {
          authReads += 1;
          return authReads === 1
            ? { code: 1, stdout: "", stderr: "not found" }
            : { code: 1, stdout: "", stderr: "read unavailable" };
        }
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json")) && args[2] === "get") {
          return { code: 0, stdout: JSON.stringify({ version: 1, failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z" }), stderr: "" };
        }
        if (args[0] === "secret" || (args[0] === "r2" && args[2] === "delete")) mutations.push(args.join(" "));
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: (message) => output.push(message),
      createIfAbsent: async (_bucket, key) => {
        expect(key).toBe("_system/auth.json");
        authAttempts += 1;
        if (authAttempts === 1) throw new Error("response lost");
        return "exists";
      },
    })).rejects.toThrow(/勝敗を推測せず停止.*内容を確認.*削除.*再実行/);
    expect(authAttempts).toBe(2);
    expect(authReads).toBe(2);
    expect(mutations).toEqual([]);
    expect(output).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  });

  it("rolls back its auth claim when a secret cannot be applied", async () => {
    const conditionalKeys: string[] = [];
    const deletes: string[] = [];
    let failedSecretAttempts = 0;
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args[0] === "secret" && args.at(-1) === "PASSWORD_PEPPER") {
          failedSecretAttempts += 1;
          return { code: 1, stdout: "", stderr: "secret unavailable" };
        }
        if (args[0] === "r2" && args[2] === "delete") {
          deletes.push(args[3]!);
          return { code: 0, stdout: "", stderr: "" };
        }
        return args[2] === "get"
          ? { code: 1, stdout: "", stderr: "not found" }
          : { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: () => undefined,
      createIfAbsent: async (_bucket, key) => { conditionalKeys.push(key); return "created"; },
    })).rejects.toThrow(/認証オブジェクトをロールバック.*再実行/);
    expect(failedSecretAttempts).toBe(3);
    expect(conditionalKeys).toEqual(["_system/login_throttle.json", "_system/auth.json"]);
    expect(deletes).toEqual(["test-bucket/_system/auth.json"]);
  });

  it("converges with fresh auth and secrets when rerun after rollback", async () => {
    const password = "long-enough-password";
    const secretInputs: string[] = [];
    let randomValue = 0;
    let storedAuth: string | undefined;
    let failFirstSecret = true;
    const dependencies = {
      command: async (args: string[], stdin?: string): Promise<CommandResult> => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json")) && args[2] === "get") {
          return storedAuth === undefined
            ? { code: 1, stdout: "", stderr: "not found" }
            : { code: 0, stdout: storedAuth, stderr: "" };
        }
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json")) && args[2] === "get") {
          return { code: 0, stdout: JSON.stringify({ version: 1, failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z" }), stderr: "" };
        }
        if (args[0] === "secret") {
          secretInputs.push(stdin!);
          if (failFirstSecret) return { code: 1, stdout: "", stderr: "secret unavailable" };
        }
        if (args[0] === "r2" && args[2] === "delete") {
          storedAuth = undefined;
          failFirstSecret = false;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts(password, password, password, password),
      random: (length: number) => new Uint8Array(length).fill(++randomValue),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: () => undefined,
      createIfAbsent: async (_bucket: string, key: string, body: string) => {
        if (!key.endsWith("auth.json")) return "created" as const;
        if (storedAuth !== undefined) return "exists" as const;
        storedAuth = body;
        return "created" as const;
      },
    };
    await expect(runSetup(["--bucket", "test-bucket"], dependencies)).rejects.toThrow(/ロールバック.*再実行/);
    expect(storedAuth).toBeUndefined();
    await runSetup(["--bucket", "test-bucket"], dependencies);

    const encoded = (value: number) => Buffer.from(new Uint8Array(32).fill(value)).toString("base64url");
    expect(secretInputs).toEqual([encoded(2), encoded(2), encoded(2), encoded(6), encoded(7)]);
    const secondDerived = pbkdf2Sync(password, new Uint8Array(16).fill(5), 600_000, 32, "sha256");
    const expectedMac = createHmac("sha256", new Uint8Array(32).fill(6)).update(secondDerived).digest("base64url");
    expect(JSON.parse(storedAuth!).password_mac.digest).toBe(expectedMac);
  });

  it("reports manual recovery when rolling back a claimed auth fails", async () => {
    let deletes = 0;
    await expect(runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args[0] === "secret") return { code: 1, stdout: "", stderr: "secret unavailable" };
        if (args[0] === "r2" && args[2] === "delete") {
          deletes += 1;
          return { code: 1, stdout: "", stderr: "delete unavailable" };
        }
        return args[2] === "get"
          ? { code: 1, stdout: "", stderr: "not found" }
          : { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: () => undefined,
      createIfAbsent: async () => "created",
    })).rejects.toThrow(/ロールバックにも失敗.*手動で auth\.json を削除/);
    expect(deletes).toBe(1);
  });

  it("reuses the canonical throttle when its conditional creation loses a race", async () => {
    let throttleReads = 0;
    await runSetup(["--bucket", "test-bucket"], {
      command: async (args) => {
        if (args.some((arg) => arg.endsWith("/_system/auth.json"))) return { code: 1, stdout: "", stderr: "not found" };
        if (args.some((arg) => arg.endsWith("/_system/login_throttle.json"))) {
          throttleReads += 1;
          return throttleReads === 1
            ? { code: 1, stdout: "", stderr: "not found" }
            : { code: 0, stdout: JSON.stringify({ version: 1, failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z" }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      prompt: prompts("long-enough-password", "long-enough-password"),
      random: (length) => new Uint8Array(length),
      now: () => new Date("2026-08-29T00:00:00.000Z"),
      output: () => undefined,
      createIfAbsent: async (_bucket, key) => key.endsWith("login_throttle.json") ? "exists" : "created",
    });
    expect(throttleReads).toBe(2);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("restores hidden-input TTY state before %s termination", async (signal) => {
    const handlers = new Map<string, () => void>();
    const rawModes: boolean[] = [];
    const removedSignals: string[] = [];
    const terminations: string[] = [];
    const tty: HiddenInputTty = {
      input: {
        isTTY: true,
        setRawMode: (enabled) => { rawModes.push(enabled); },
        resume: () => undefined,
        pause: () => undefined,
        on: () => undefined,
        off: () => undefined,
      },
      output: { isTTY: true, write: () => undefined },
      signals: {
        on: (name, handler) => { handlers.set(name, handler); },
        off: (name) => { removedSignals.push(name); handlers.delete(name); },
        terminate: (name) => { terminations.push(name); },
      },
    };
    const pending = readHidden(tty);
    handlers.get(signal)!();
    await expect(pending).rejects.toThrow(`${signal} によりセットアップを終了しました`);
    expect(rawModes).toEqual([true, false]);
    expect(removedSignals).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    expect(terminations).toEqual([signal]);
  });
});

function sequence(start: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => start + index);
}

function prompts(...values: string[]): () => Promise<string> {
  return async () => values.shift()!;
}
