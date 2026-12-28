import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { stableJson } from "../src/protocol/stable-json";
import { initialThrottle, validThrottle } from "../src/auth/throttle";
import { createRemoteObjectIfAbsent, type ConditionalCreateResult } from "./conditional-r2-create";

export interface CommandResult { code: number; stdout: string; stderr: string }
export interface SetupDependencies {
  command(args: string[], stdin?: string): Promise<CommandResult>;
  prompt(): Promise<string>;
  random(length: number): Uint8Array;
  now(): Date;
  output(message: string): void;
  createIfAbsent(bucket: string, key: string, body: string): Promise<ConditionalCreateResult>;
}

type HiddenSignal = "SIGINT" | "SIGTERM" | "SIGHUP";
export interface HiddenInputTty {
  input: {
    isTTY?: boolean;
    setRawMode?(enabled: boolean): void;
    resume(): void;
    pause(): void;
    on(event: "data", listener: (chunk: Buffer) => void): void;
    off(event: "data", listener: (chunk: Buffer) => void): void;
  };
  output: { isTTY?: boolean; write(value: string): void };
  signals: {
    on(signal: HiddenSignal, listener: () => void): void;
    off(signal: HiddenSignal, listener: () => void): void;
    terminate(signal: HiddenSignal): void;
  };
}

export function parseSetupArgs(args: string[]): { bucket: string } {
  if (args.length !== 2 || args[0] !== "--bucket" || !/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(args[1] ?? "")) {
    throw new Error("使い方: npm run setup:auth -- --bucket <bucket-name>");
  }
  return { bucket: args[1]! };
}

export async function runSetup(args: string[], dependencies: SetupDependencies): Promise<void> {
  const { bucket } = parseSetupArgs(args);
  await successful(dependencies, ["whoami"]);
  const existing = await dependencies.command(["r2", "object", "get", `${bucket}/_system/auth.json`, "--remote", "--pipe"]);
  if (existing.code === 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(existing.stdout); } catch { throw new Error("既存の認証オブジェクトが破損しているため、上書きしません"); }
    if (record(parsed) && parsed.setup_complete === true) throw new Error("認証は設定済みのため、上書きしません");
    throw new Error("未完成の認証オブジェクトがあります。確認してから再試行してください");
  }
  if (!/not found|404|does not exist/i.test(existing.stderr)) throw new Error("既存の認証オブジェクトを確認できませんでした");
  const existingThrottle = await dependencies.command(["r2", "object", "get", `${bucket}/_system/login_throttle.json`, "--remote", "--pipe"]);
  let throttleExists = false;
  if (existingThrottle.code === 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(existingThrottle.stdout); } catch { throw new Error("既存の throttle オブジェクトが破損しているため、上書きしません"); }
    if (!validThrottle(parsed)) throw new Error("既存の throttle オブジェクトが破損しているため、上書きしません");
    throttleExists = true;
  } else if (!/not found|404|does not exist/i.test(existingThrottle.stderr)) {
    throw new Error("既存の throttle オブジェクトを確認できませんでした");
  }

  let password: string;
  for (;;) {
    password = await dependencies.prompt();
    const confirmation = await dependencies.prompt();
    if (Array.from(password).length < 12) {
      dependencies.output("パスワードは12 Unicode コードポイント以上にしてください。16文字以上を推奨します。");
      continue;
    }
    if (password !== confirmation) {
      dependencies.output("パスワードが一致しません。もう一度入力してください。");
      continue;
    }
    break;
  }
  const salt = dependencies.random(16);
  const pepper = dependencies.random(32);
  const sessionKey = dependencies.random(32);
  const uploadBytes = dependencies.random(32);
  for (const [value, length] of [[salt, 16], [pepper, 32], [sessionKey, 32], [uploadBytes, 32]] as const) {
    if (value.length < length) throw new Error("安全な乱数生成元から必要な長さの値を取得できませんでした");
  }
  const derived = pbkdf2Sync(password, salt, 600_000, 32, "sha256");
  const uploadToken = base64url(uploadBytes);
  const auth = {
    schema_version: 1,
    kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: base64url(salt), dk_len: 32 },
    password_mac: { algorithm: "HMAC-SHA256", digest: createHmac("sha256", pepper).update(derived).digest("base64url") },
    upload_token_hash: { algorithm: "SHA-256", digest: createHash("sha256").update(uploadToken).digest("base64url") },
    session_generation: 1,
    setup_complete: true,
  };
  if (!throttleExists) {
    const created = await retryConditionalCreate(dependencies, bucket, "_system/login_throttle.json", stableJson(initialThrottle(dependencies.now().toISOString())));
    if (created !== "created") {
      const canonical = await dependencies.command(["r2", "object", "get", `${bucket}/_system/login_throttle.json`, "--remote", "--pipe"]);
      let parsed: unknown;
      try { parsed = canonical.code === 0 ? JSON.parse(canonical.stdout) : undefined; }
      catch { parsed = undefined; }
      if (!validThrottle(parsed)) throw new Error("競合して作成された throttle オブジェクトが破損しているため、続行しません");
    }
  }
  const authBody = stableJson(auth);
  const authResult = await retryConditionalCreate(dependencies, bucket, "_system/auth.json", authBody);
  if (authResult === "exists") throw new Error("別のセットアップが認証を完了したため、上書きしません");
  if (authResult === "indeterminate") {
    let canonical: CommandResult;
    try {
      canonical = await dependencies.command(["r2", "object", "get", `${bucket}/_system/auth.json`, "--remote", "--pipe"]);
    } catch {
      throw indeterminateAuthError();
    }
    if (canonical.code !== 0) throw indeterminateAuthError();
    if (!Buffer.from(canonical.stdout, "utf8").equals(Buffer.from(authBody, "utf8"))) {
      throw new Error("別のセットアップが認証を完了したため、上書きしません");
    }
  }
  try {
    await retry(dependencies, ["secret", "put", "PASSWORD_PEPPER"], base64url(pepper));
    await retry(dependencies, ["secret", "put", "SESSION_HMAC_KEY"], base64url(sessionKey));
  } catch {
    let rollback: CommandResult;
    try {
      rollback = await dependencies.command(["r2", "object", "delete", `${bucket}/_system/auth.json`, "--remote"]);
    } catch {
      throw new Error("Worker Secrets の適用に失敗し、認証オブジェクトのロールバックにも失敗しました。手動で auth.json を削除してから再実行してください");
    }
    if (rollback.code !== 0 && !/not found|404|does not exist/i.test(rollback.stderr)) {
      throw new Error("Worker Secrets の適用に失敗し、認証オブジェクトのロールバックにも失敗しました。手動で auth.json を削除してから再実行してください");
    }
    throw new Error("Worker Secrets の適用に失敗したため、認証オブジェクトをロールバックしました。セットアップを再実行してください");
  }
  dependencies.output("このアップロードトークンを今すぐ保存してください。再表示はできません:");
  dependencies.output(uploadToken);
  dependencies.output("設定を確認した後、npm run deploy を手動で実行してください。");
}

async function retryConditionalCreate(
  dependencies: SetupDependencies,
  bucket: string,
  key: string,
  body: string,
): Promise<ConditionalCreateResult | "indeterminate"> {
  let responseMayHaveBeenLost = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await dependencies.createIfAbsent(bucket, key, body);
      return result === "exists" && responseMayHaveBeenLost ? "indeterminate" : result;
    } catch {
      responseMayHaveBeenLost = true;
    }
  }
  throw new Error("R2 の条件付き作成が3回失敗しました。無条件 PUT には切り替えません");
}

function indeterminateAuthError(): Error {
  return new Error("auth.json の作成結果を確認できないため、勝敗を推測せず停止します。auth.json の内容を確認し、この実行で作成された Secrets 未適用のオブジェクトなら削除してからセットアップを再実行してください");
}

async function retry(dependencies: SetupDependencies, args: string[], stdin: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await dependencies.command(args, stdin);
    if (result.code === 0) return;
  }
  throw new Error("セットアップコマンドが3回失敗しました。認証状態を確認してから手動復旧してください");
}

async function successful(dependencies: SetupDependencies, args: string[]): Promise<void> {
  const result = await dependencies.command(args);
  if (result.code !== 0) throw new Error("Wrangler の事前確認に失敗しました。ログイン状態とバケットへのアクセスを確認してください");
}

function base64url(value: Uint8Array): string { return Buffer.from(value).toString("base64url"); }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

async function command(args: string[], stdin?: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === "win32" ? "node_modules/.bin/wrangler.cmd" : "node_modules/.bin/wrangler", args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

export async function readHidden(tty: HiddenInputTty = processTty): Promise<string> {
  if (!tty.input.isTTY || !tty.output.isTTY || tty.input.setRawMode === undefined) throw new Error("パスワードを非表示で入力するには TTY が必要です");
  tty.output.write("パスワード: ");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let raw = false;
  let failure: unknown;
  let result: string | undefined;
  let onData: (chunk: Buffer) => void;
  const signalHandlers = new Map<HiddenSignal, () => void>();
  const input = new Promise<string>((resolve, reject) => {
    let value = "";
    const decoder = new StringDecoder("utf8");
    onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) { reject(new Error("セットアップを中止しました")); return; }
        if (byte === 13 || byte === 10) { resolve(value); return; }
        if (byte === 127 || byte === 8) value = Array.from(value).slice(0, -1).join("");
        else value += decoder.write(Buffer.from([byte]));
      }
    };
    tty.input.on("data", onData);
    for (const signal of signals) {
      const handler = () => reject(new HiddenInputSignal(signal));
      signalHandlers.set(signal, handler);
      tty.signals.on(signal, handler);
    }
  });
  try {
    tty.input.setRawMode(true);
    raw = true;
    tty.input.resume();
    result = await input;
  } catch (error) {
    failure = error;
  } finally {
    tty.input.off("data", onData!);
    for (const signal of signals) tty.signals.off(signal, signalHandlers.get(signal)!);
    if (raw) tty.input.setRawMode(false);
    tty.input.pause();
    tty.output.write("\n");
  }
  if (failure instanceof HiddenInputSignal) {
    tty.signals.terminate(failure.signal);
    throw new Error(`${failure.signal} によりセットアップを終了しました`);
  }
  if (failure !== undefined) throw failure;
  return result!;
}

class HiddenInputSignal extends Error {
  constructor(readonly signal: HiddenSignal) { super(signal); }
}

const processTty: HiddenInputTty = {
  input: process.stdin,
  output: process.stdout,
  signals: {
    on: (signal, listener) => { process.on(signal, listener); },
    off: (signal, listener) => { process.off(signal, listener); },
    terminate: (signal) => { process.kill(process.pid, signal); },
  },
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSetup(process.argv.slice(2), { command, prompt: readHidden, random: randomBytes, now: () => new Date(), output: console.log, createIfAbsent: createRemoteObjectIfAbsent })
    .catch((error) => { console.error(error instanceof Error ? error.message : "セットアップに失敗しました"); process.exitCode = 1; });
}
