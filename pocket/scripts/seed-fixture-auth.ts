import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { stableJson } from "../src/protocol/stable-json";
import { validAuthConfig } from "../src/auth/auth-config";

interface SeedOptions { remote: boolean; bucket?: string }
interface CommandResult { code: number; stdout: string; stderr: string }
export interface SeedDependencies {
  command(args: string[], stdin?: string): Promise<CommandResult>;
  read(path: URL): Promise<string>;
  output(message: string): void;
}

export function parseSeedArgs(args: string[]): SeedOptions {
  if (args.length === 0 || (args.length === 1 && args[0] === "--local")) return { remote: false };
  if (args.length === 4 && args[0] === "--remote" && args[1] === "--bucket" && /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(args[2] ?? "") && args[3] === "--i-understand-this-overwrites-auth") {
    return { remote: true, bucket: args[2] };
  }
  throw new Error("リモートへの seed には --remote --bucket <name> --i-understand-this-overwrites-auth が必要です");
}

export async function buildFixtureObjects(read: SeedDependencies["read"]): Promise<{ auth: string; throttle: string; pepper: string; sessionKey: string; uploadToken: string }> {
  const vector = JSON.parse(await read(new URL("../fixtures/auth-v1/vectors.json", import.meta.url)));
  const item = vector.vectors[0];
  const fixture = vector.fixture_environment;
  const auth = stableJson({
    schema_version: 1,
    kdf: { name: "PBKDF2-HMAC-SHA256", iterations: item.iterations, salt: item.salt, dk_len: item.dk_len },
    password_mac: { algorithm: "HMAC-SHA256", digest: item.password_mac },
    upload_token_hash: { algorithm: "SHA-256", digest: fixture.upload_token_hash },
    session_generation: 1,
    setup_complete: true,
  });
  return {
    auth,
    throttle: stableJson({ failures: 0, not_before: null, updated_at: "2026-08-29T00:00:00.000Z", version: 1 }),
    pepper: item.pepper,
    sessionKey: fixture.session_hmac_key,
    uploadToken: fixture.upload_token,
  };
}

export async function runSeed(args: string[], dependencies: SeedDependencies): Promise<void> {
  const options = parseSeedArgs(args);
  const fixture = await buildFixtureObjects(dependencies.read);
  let bucket = options.bucket;
  if (!options.remote) {
    const config = JSON.parse(await dependencies.read(new URL("../wrangler.jsonc", import.meta.url)));
    bucket = config.r2_buckets?.find((entry: { binding?: string }) => entry.binding === "POCKET_BUCKET")?.bucket_name;
    if (typeof bucket !== "string") throw new Error("wrangler.jsonc に POCKET_BUCKET がありません");
  } else {
    const existing = await dependencies.command(["r2", "object", "get", `${bucket}/_system/auth.json`, "--remote", "--pipe"]);
    if (existing.code === 0) {
      let parsed: unknown;
      try { parsed = JSON.parse(existing.stdout); } catch { throw new Error("リモートの認証オブジェクトが破損しているため、上書きしません"); }
      if (validAuthConfig(parsed)) throw new Error("リモートの認証は設定済みのため、上書きしません");
      throw new Error("リモートの認証オブジェクトが未完成のため、上書きしません");
    }
    if (!/not found|404|does not exist/i.test(existing.stderr)) throw new Error("リモートの認証状態を確認できませんでした");
  }
  const location = options.remote ? "--remote" : "--local";
  await put(dependencies, ["r2", "object", "put", `${bucket}/_system/login_throttle.json`, location, "--pipe", "--content-type", "application/json"], fixture.throttle);
  await put(dependencies, ["r2", "object", "put", `${bucket}/_system/auth.json`, location, "--pipe", "--content-type", "application/json"], fixture.auth);
  dependencies.output("公開テスト用 fixture です。本番ではこれらの値を決して使用しないでください。");
  dependencies.output(`PASSWORD_PEPPER=${fixture.pepper}`);
  dependencies.output(`SESSION_HMAC_KEY=${fixture.sessionKey}`);
  dependencies.output(`スモークテスト用アップロードトークン: ${fixture.uploadToken}`);
}

async function put(dependencies: SeedDependencies, args: string[], stdin: string): Promise<void> {
  if ((await dependencies.command(args, stdin)).code !== 0) throw new Error("fixture の seed コマンドに失敗しました");
}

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

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSeed(process.argv.slice(2), { command, read: (url) => readFile(url, "utf8"), output: console.log })
    .catch((error) => { console.error(error instanceof Error ? error.message : "fixture の seed に失敗しました"); process.exitCode = 1; });
}
