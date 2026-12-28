import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { stableJson } from "../src/protocol/stable-json";
import { validAuthConfig } from "../src/auth/auth-config";

const DEV_VARS = new URL("../.dev.vars", import.meta.url);
const AUTH_KEY = "_system/auth.json";
const THROTTLE_KEY = "_system/login_throttle.json";
/** 初回設定のトークンの verifier。auth の fixture には無いため、vitest.config.ts と同じ公開のテスト値を使う。 */
const FIXTURE_SETUP_TOKEN_HASH = "HZYAzRqymAVzDuOlP_WRf8SVQimYG1j547UlGGpS4P4";

interface SeedOptions { remote: boolean; bucket?: string; writeDevVars?: boolean }
interface CommandResult { code: number; stdout: string; stderr: string }
export interface SeedDependencies {
  command(args: string[], stdin?: string): Promise<CommandResult>;
  read(path: URL): Promise<string>;
  /** .dev.vars が有るか。リンク切れの symlink も、有るものとして扱う。 */
  devVarsExists(): Promise<boolean>;
  /** .dev.vars を新しく作る。既に有れば失敗する。 */
  createDevVars(content: string): Promise<void>;
  output(message: string): void;
}

export function parseSeedArgs(args: string[]): SeedOptions {
  if (args.length === 0 || (args.length === 1 && args[0] === "--local")) return { remote: false };
  if (args.includes("--write-dev-vars")) {
    if (args.length === 2 && args[0] === "--local" && args[1] === "--write-dev-vars") return { remote: false, writeDevVars: true };
    throw new Error("--write-dev-vars は、--local --write-dev-vars の形でだけ使えます");
  }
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
  let present: ReadonlySet<string> = new Set();
  if (!options.remote) {
    const config = JSON.parse(await dependencies.read(new URL("../wrangler.jsonc", import.meta.url)));
    bucket = config.r2_buckets?.find((entry: { binding?: string }) => entry.binding === "POCKET_BUCKET")?.bucket_name;
    if (typeof bucket !== "string") throw new Error("wrangler.jsonc に POCKET_BUCKET がありません");
    if (options.writeDevVars === true) present = await assertNothingToLose(bucket, fixture, dependencies);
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
  for (const [key, content] of [[THROTTLE_KEY, fixture.throttle], [AUTH_KEY, fixture.auth]] as const) {
    if (present.has(key)) continue;
    await put(dependencies, ["r2", "object", "put", `${bucket}/${key}`, location, "--pipe", "--content-type", "application/json"], content);
  }
  // 投入が終わってから作る。途中で失敗しても .dev.vars は無いままなので、同じコマンドでやり直せる。
  if (options.writeDevVars === true) {
    await dependencies.createDevVars(
      `# 公開テスト用 fixture の値。手元で動かすためだけに使う。\nSETUP_TOKEN_HASH=${FIXTURE_SETUP_TOKEN_HASH}\nPASSWORD_PEPPER=${fixture.pepper}\nSESSION_HMAC_KEY=${fixture.sessionKey}\n`,
    );
    dependencies.output("pocket/.dev.vars を作りました。");
  }
  dependencies.output("公開テスト用 fixture です。本番ではこれらの値を決して使用しないでください。");
  dependencies.output(`PASSWORD_PEPPER=${fixture.pepper}`);
  dependencies.output(`SESSION_HMAC_KEY=${fixture.sessionKey}`);
  dependencies.output(`スモークテスト用アップロードトークン: ${fixture.uploadToken}`);
}

/**
 * .dev.vars が有るか、手元の認証か試行制限が fixture と違うなら、何も書かずに止める。
 * 返すのは、fixture と同じ内容がすでに有り、書き直さなくてよいオブジェクトの key。
 */
async function assertNothingToLose(bucket: string, fixture: { auth: string; throttle: string }, dependencies: SeedDependencies): Promise<Set<string>> {
  if (await dependencies.devVarsExists()) throw new Error("pocket/.dev.vars が既にあるため、何も書きません");
  const present = new Set<string>();
  const different: string[] = [];
  for (const [key, expected] of [[AUTH_KEY, fixture.auth], [THROTTLE_KEY, fixture.throttle]] as const) {
    const existing = await dependencies.command(["r2", "object", "get", `${bucket}/${key}`, "--local", "--pipe"]);
    if (existing.code === 0) {
      if (existing.stdout === expected) present.add(key);
      else different.push(key);
    } else if (!existing.stderr.includes("The specified key does not exist.")) {
      throw new Error(`ローカルの ${key} の状態を確認できないため、何も書きません`);
    }
  }
  if (different.length === 0) return present;
  throw new Error(
    `ローカルの ${different.join(" と ")} が fixture と違うため、何も書きません。` +
    "消してよければ、cd pocket && npm run seed:fixture で fixture に置き換えるか、pocket/.wrangler/ を消してから、もう一度実行します",
  );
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

async function exists(path: URL): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

export async function createNewFile(path: URL, content: string): Promise<void> {
  try {
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") throw new Error("pocket/.dev.vars が既にあるため、上書きしません");
    // 書きかけのものを残すと、次からは有るものとして扱われる。
    await rm(path, { force: true });
    throw error;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSeed(process.argv.slice(2), {
    command,
    read: (url) => readFile(url, "utf8"),
    devVarsExists: () => exists(DEV_VARS),
    createDevVars: (content) => createNewFile(DEV_VARS, content),
    output: console.log,
  })
    .catch((error) => { console.error(error instanceof Error ? error.message : "fixture の seed に失敗しました"); process.exitCode = 1; });
}
