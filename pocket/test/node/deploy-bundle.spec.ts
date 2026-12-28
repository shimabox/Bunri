import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gitEnvironment,
  main,
  parseBundleArgs,
  readBundle,
  readSource,
  runBundle,
  type BundleDependencies,
} from "../../scripts/build-deploy-bundle";
import {
  ALLOWED_BUNDLED_PACKAGES,
  bundleProblems,
  createDeployConfig,
  createManifest,
  createTarGz,
  dryRunProblems,
  isLocalSecretFile,
  matchBundledPackages,
  minimumNodeVersion,
  pathProblems,
  serializeJson,
  sha256,
  type BundleFiles,
  type BundledPackage,
  type JsonObject,
} from "../../scripts/lib/deploy-bundle";

/** 書き出しの途中の様子を見たり、失敗させたりする。 */
const disk = vi.hoisted(() => ({
  /** パスの末尾がこれに一致するファイルの書き込みを、途中まで書いてから失敗させる。 */
  fullAt: undefined as string | undefined,
  /** 移動先の末尾がこれに一致する rename を失敗させる。 */
  failRenameTo: undefined as string | undefined,
  /** ファイルを書く直前に呼ぶ。 */
  beforeWrite: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof original.writeFile = async (path, data, options) => {
    disk.beforeWrite?.(String(path));
    if (disk.fullAt === undefined || !String(path).endsWith(disk.fullAt)) return original.writeFile(path, data, options);
    await original.writeFile(path, "partial", options);
    throw new Error("ENOSPC: no space left on device");
  };
  const rename: typeof original.rename = async (from, to) => {
    if (disk.failRenameTo !== undefined && String(to).endsWith(disk.failRenameTo)) throw new Error("EIO: i/o error, rename");
    return original.rename(from, to);
  };
  return { ...original, writeFile, rename };
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const DRY_RUN_OUTPUT = `Total Upload: 77.29 KiB / gzip: 16.80 KiB
Your Worker has access to the following bindings:
Binding                                      Resource
env.POCKET_BUCKET (bunri-pocket)             R2 Bucket
env.LOGIN_RATE_LIMITER (20 requests/10s)     Rate Limit
env.ASSETS                                   Assets

--dry-run: exiting now.
`;
const repositoryConfigText = await readFile(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
const repositoryConfig = () => JSON.parse(repositoryConfigText) as JsonObject;
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array | undefined) => new TextDecoder().decode(value);

const temporaryDirectories: string[] = [];
async function temporaryDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "bunri-pocket-test-")));
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(disk, { fullAt: undefined, failRenameTo: undefined, beforeWrite: undefined });
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function manifestInput(files: BundleFiles, bundledPackages: BundledPackage[] = []) {
  return {
    version: "1.2.3",
    source: { tag: "v1.2.3", commit: COMMIT },
    wranglerVersion: "4.127.1",
    nodeMinimum: "22.0.0",
    bundledPackages,
    files,
  };
}

function validBundle(entry = "export default {};\n", bundledPackages: BundledPackage[] = []): BundleFiles {
  const files: BundleFiles = new Map([
    ["wrangler.jsonc", bytes(serializeJson(createDeployConfig(repositoryConfig())))],
    ["public/index.html", bytes("<!doctype html>\n")],
    ["public/icon.png", new Uint8Array([0x89, 0x50, 0xff, 0x00])],
    ["index.js", bytes(entry)],
    ["LICENSE", bytes("MIT License\n")],
  ]);
  files.set("manifest.json", bytes(createManifest(manifestInput(files, bundledPackages))));
  return files;
}

/** ファイルを差し替え、manifest も中身に合わせて作り直す。 */
function withFile(path: string, content: string): BundleFiles {
  const files = validBundle();
  files.set(path, bytes(content));
  files.set("manifest.json", bytes(createManifest(manifestInput(files))));
  return files;
}

const problems = (files: BundleFiles, forbiddenTexts: { label: string; text: string }[] = []) => bundleProblems(files, { forbiddenTexts });

describe("deploy config", () => {
  it("differs from wrangler.jsonc only in the documented keys", () => {
    const source = repositoryConfig();
    const { $schema: _schema, main: _main, ...unchanged } = source;
    expect(createDeployConfig(source)).toEqual({
      ...unchanged,
      main: "index.js",
      no_bundle: true,
      find_additional_modules: false,
      workers_dev: true,
    });
    expect(source).toEqual(repositoryConfig());
  });

  it("keeps preview URLs disabled, required secrets, and resource settings", () => {
    const config = createDeployConfig(repositoryConfig());
    expect(config).toMatchObject({
      name: "bunri-pocket",
      preview_urls: false,
      secrets: { required: ["SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"] },
      r2_buckets: [{ binding: "POCKET_BUCKET", bucket_name: "bunri-pocket" }],
      assets: { directory: "./public", binding: "ASSETS", run_worker_first: ["/api/*"] },
      ratelimits: [{ name: "LOGIN_RATE_LIMITER", namespace_id: "1001", simple: { limit: 20, period: 10 } }],
    });
    for (const key of ["$schema", "account_id", "route", "routes", "vars"]) expect(config).not.toHaveProperty(key);
  });

  it.each(["account_id", "route", "routes", "vars", "env", "build", "unsafe", "unknown_key"])("rejects a source config with %s", (key) => {
    expect(() => createDeployConfig({ ...repositoryConfig(), [key]: "value" })).toThrow(`wrangler.jsonc に ${key} を含められません`);
  });

  it.each([
    ["preview_urls", { preview_urls: true }],
    ["name", { name: "another-name" }],
    ["r2_buckets", { r2_buckets: [] }],
    ["secrets.required", { secrets: { required: ["PASSWORD_PEPPER"] } }],
    ["assets.directory", { assets: { directory: "./dist" } }],
  ])("rejects a source config with an unexpected %s", (label, change) => {
    expect(() => createDeployConfig({ ...repositoryConfig(), ...change })).toThrow(label);
  });

  it.each<[string, unknown]>([
    ["name", "local-secret-value"],
    ["main", "local-secret-value"],
    ["no_bundle", "local-secret-value"],
    ["find_additional_modules", "local-secret-value"],
    ["workers_dev", "local-secret-value"],
    ["preview_urls", "local-secret-value"],
    ["secrets", "local-secret-value"],
    ["secrets", { required: ["local-secret-value"] }],
    ["r2_buckets", [{ binding: "POCKET_BUCKET", bucket_name: "bunri-pocket", jurisdiction: "local-secret-value" }]],
    ["assets", "local-secret-value"],
    ["assets", { directory: "local-secret-value" }],
    ["ratelimits", "local-secret-value"],
    ["ratelimits", ["local-secret-value"]],
    ["ratelimits", [{ name: "LOGIN_RATE_LIMITER", namespace_id: "1001", simple: "local-secret-value" }]],
  ])("names an unexpected %s without showing its value (%j)", (key, value) => {
    const config = { ...createDeployConfig(repositoryConfig()), [key]: value };
    const found = problems(withFile("wrangler.jsonc", serializeJson(config)));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`wrangler.jsonc の ${key}`);
    expect(found[0]).not.toContain("local-secret-value");
  });
});

describe("deploy manifest", () => {
  it("has the documented fields in a fixed order", () => {
    const files: BundleFiles = new Map([["index.js", bytes("abc")], ["LICENSE", bytes("")]]);
    expect(createManifest(manifestInput(files, [{ name: "example", version: "1.0.0", license: "MIT" }]))).toBe(`{
  "schema_version": 1,
  "app": {
    "name": "bunri-pocket",
    "version": "1.2.3"
  },
  "source": {
    "tag": "v1.2.3",
    "commit": "${COMMIT}"
  },
  "wrangler": {
    "version": "4.127.1"
  },
  "node": {
    "minimum": "22.0.0"
  },
  "entry": "index.js",
  "config": "wrangler.jsonc",
  "assets_dir": "public",
  "resources": {
    "worker_name": "bunri-pocket",
    "bucket_name": "bunri-pocket",
    "bucket_binding": "POCKET_BUCKET"
  },
  "secrets": [
    "SETUP_TOKEN_HASH",
    "PASSWORD_PEPPER",
    "SESSION_HMAC_KEY"
  ],
  "bundled_packages": [
    {
      "name": "example",
      "version": "1.0.0",
      "license": "MIT"
    }
  ],
  "files": [
    {
      "path": "LICENSE",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "size": 0
    },
    {
      "path": "index.js",
      "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      "size": 3
    }
  ]
}
`);
  });

  it("is byte-identical for the same input regardless of file order", () => {
    const files = validBundle();
    const reversed: BundleFiles = new Map([...files].reverse());
    expect(createManifest(manifestInput(reversed))).toBe(createManifest(manifestInput(files)));
  });

  it("reads the minimum Node.js version only from a plain lower bound", () => {
    expect(minimumNodeVersion(">=22.0.0")).toBe("22.0.0");
    for (const value of [">=22", "^22.0.0", ">=22.0.0 <25", undefined]) expect(() => minimumNodeVersion(value)).toThrow("engines.node");
  });
});

describe("bundle inspection", () => {
  it("accepts a valid bundle", () => {
    expect(problems(validBundle(), [{ label: "ホームのパス", text: "/somewhere/else" }])).toEqual([]);
  });

  it("finds files that are missing from the manifest or from the bundle", () => {
    const extra = validBundle();
    extra.set("public/extra.js", bytes(""));
    expect(problems(extra)).toEqual(["manifest.json に無いファイルです: public/extra.js"]);
    const missing = validBundle();
    missing.delete("public/icon.png");
    expect(problems(missing)).toEqual(["manifest.json にあるファイルが一式にありません: public/icon.png"]);
  });

  it("finds hash and size mismatches", () => {
    const sameSize = validBundle();
    sameSize.set("LICENSE", bytes("MIT Licence\n"));
    expect(problems(sameSize)).toEqual(["SHA-256 が manifest.json と違います: LICENSE"]);
    const longer = validBundle();
    longer.set("LICENSE", bytes("MIT License\n\n"));
    expect(problems(longer)).toEqual(["大きさが manifest.json と違います: LICENSE", "SHA-256 が manifest.json と違います: LICENSE"]);
  });

  it.each([
    "README.md", "src/index.ts", "index.js.map", "public/app.js.map", "public/app.js.MAP",
    "public/.wrangler/state", "node_modules/example/index.js", "public/../secret", "public//index.js", "public\\index.js",
  ])("rejects %s even when the manifest lists it", (path) => {
    expect(problems(withFile(path, ""))).toContain(`一式に含められないファイルです: ${path}`);
  });

  it.each([
    ".env", ".dev.vars", ".dev.vars.local", "public/.env", "public/.env.local", "public/.env.production.local", "public/.ENV",
    "public/.dev.vars", "public/.dev.vars.staging", "public/nested/deep/.env.local", "public/.env/config.js",
    "public/.env.example", "public/.dev.vars.example",
  ])("rejects the local secret file %s at any depth", (path) => {
    expect(isLocalSecretFile(path)).toBe(true);
    expect(pathProblems([path])).toEqual([`一式に含められないファイルです: ${path}`]);
    expect(problems(withFile(path, ""))).toContain(`一式に含められないファイルです: ${path}`);
  });

  it.each(["public/env.js", "public/.envrc", "public/app.env", "public/dev.vars", "public/.environment/a.js"])("accepts %s, which only resembles a local secret file", (path) => {
    expect(isLocalSecretFile(path)).toBe(false);
    expect(problems(withFile(path, ""))).toEqual([]);
  });

  it.each(["index.js", "LICENSE", "wrangler.jsonc", "manifest.json", "public/index.html"])("requires %s", (path) => {
    const files = validBundle();
    files.delete(path);
    expect(problems(files)).toContain(`${path} がありません`);
  });

  it("finds local paths in any file, including binary files", () => {
    const forbidden = [{ label: "ビルドした場所の絶対パス", text: "/build/場所" }];
    expect(problems(withFile("index.js", "// /build/場所/src/index.ts\n"), forbidden)).toEqual(["index.js に ビルドした場所の絶対パス が含まれています"]);
    const binary = validBundle();
    binary.set("public/icon.png", new Uint8Array([0xff, 0x00, ...bytes("/build/場所"), 0xfe]));
    binary.set("manifest.json", bytes(createManifest(manifestInput(binary))));
    expect(problems(binary, forbidden)).toEqual(["public/icon.png に ビルドした場所の絶対パス が含まれています"]);
  });

  it("finds home directories of the machine that built the bundle", () => {
    for (const path of ["/Users/someone/project", "/home/runner/work"]) {
      expect(problems(withFile("public/app.js", `// ${path}\n`))).toEqual(["public/app.js にホームディレクトリの形の絶対パスが含まれています"]);
    }
  });

  it.each([".dev.vars", ".wrangler/", "node_modules/"])("finds %s in file contents", (fragment) => {
    expect(problems(withFile("public/app.js", `// ${fragment}\n`))).toEqual([`public/app.js に ${fragment} が含まれています`]);
  });

  it.each(["index.js", "public/app.js", "public/app.css", "LICENSE"])("rejects a source map embedded in %s even when the manifest hash matches", (path) => {
    const comment = (url: string) => (path.endsWith(".css") ? `/*# sourceMappingURL=${url} */\n` : `//# sourceMappingURL=${url}\n`);
    expect(problems(withFile(path, comment("data:application/json;base64,e30=")))).toEqual([`${path} に sourceMappingURL=data: が含まれています`]);
    expect(problems(withFile(path, comment("index.js.map")))).toEqual([]);
  });

  it.each([
    ["an upper-case scheme", "DATA:"],
    ["a mixed-case scheme", "Data:"],
    ["a space", " data:"],
    ["a tab and an upper-case scheme", "\tDATA:"],
    ["several kinds of whitespace", " \t\u00a0\u3000data:"],
    ["a control character", "\u0001data:"],
    ["a line break", "\r\n  data:"],
  ])("rejects an embedded source map written with %s", (_label, url) => {
    const content = `//# sourceMappingURL=${url}application/json;base64,e30=\n`;
    expect(problems(withFile("public/app.js", content))).toEqual(["public/app.js に sourceMappingURL=data: が含まれています"]);
  });

  it.each(["metadata:1", "app.js.map?data:", "https://example.invalid/data:/app.js.map"])("accepts the source map reference %s, which is not a data URL", (url) => {
    expect(problems(withFile("public/app.js", `//# sourceMappingURL=${url}\n`))).toEqual([]);
  });

  it("rejects bundled third-party packages unless they are on the allow list", () => {
    const entry = "// node_modules/example/index.js\n// node_modules/@scope/part/node_modules/inner/a.js\n";
    expect(ALLOWED_BUNDLED_PACKAGES).toEqual([]);
    expect(matchBundledPackages(bytes(entry))).toEqual({ packages: [], unknown: ["example", "@scope/part", "inner"] });
    expect(problems(withFile("index.js", entry))).toContain("index.js に許可リストに無いパッケージが含まれています: @scope/part");

    const example = { name: "example", version: "1.0.0", license: "MIT" };
    const listed = validBundle("// node_modules/example/index.js\n", [example]);
    expect(bundleProblems(listed, { forbiddenTexts: [], allowedPackages: [example] })).toEqual([]);
    const unlisted = validBundle("// node_modules/example/index.js\n");
    expect(bundleProblems(unlisted, { forbiddenTexts: [], allowedPackages: [example] })).toEqual(["manifest.json の項目、並び、書式のどれかが決められた形と違います"]);
  });

  it.each([
    ["schema_version", { schema_version: 2 }, "schema_version"],
    ["app.version", { app: { name: "bunri-pocket", version: "1.2" }, source: { tag: null, commit: COMMIT } }, "app.version"],
    ["source.tag", { source: { tag: "v9.9.9", commit: COMMIT } }, "source.tag"],
    ["source.commit", { source: { tag: null, commit: "0123456" } }, "source.commit"],
    ["wrangler.version", { wrangler: {} }, "wrangler.version"],
    ["node.minimum", { node: { minimum: ">=22" } }, "node.minimum"],
    ["files", { files: {} }, "files"],
    ["a fixed value", { entry: "main.js" }, "項目、並び、書式"],
    ["an unknown field", { built_at: "2026-01-01" }, "項目、並び、書式"],
  ])("rejects a manifest with an unexpected %s", (_label, change, message) => {
    const files = validBundle();
    files.set("manifest.json", bytes(serializeJson({ ...JSON.parse(text(files.get("manifest.json"))), ...change })));
    const found = problems(files);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(message);
  });

  it("rejects JSON files that are not in the canonical strict form", () => {
    const files = validBundle();
    files.set("manifest.json", bytes(text(files.get("manifest.json")).trimEnd()));
    expect(problems(files)).toEqual(["manifest.json の項目、並び、書式のどれかが決められた形と違います"]);
    expect(problems(withFile("wrangler.jsonc", `// comment\n${text(validBundle().get("wrangler.jsonc"))}`))).toEqual(["wrangler.jsonc が厳密な JSON のオブジェクトではありません"]);
    expect(problems(withFile("wrangler.jsonc", JSON.stringify(createDeployConfig(repositoryConfig()))))).toEqual(["wrangler.jsonc の書式が決められた形と違います"]);
  });

  it("rejects a deploy config that would change where or how the Worker is deployed", () => {
    const config = createDeployConfig(repositoryConfig());
    expect(problems(withFile("wrangler.jsonc", serializeJson({ ...config, account_id: "x" })))).toEqual(["wrangler.jsonc に account_id を含められません"]);
    expect(problems(withFile("wrangler.jsonc", serializeJson({ ...config, preview_urls: true })))).toEqual(["wrangler.jsonc の preview_urls が false ではありません"]);
  });
});

describe("dry-run inspection", () => {
  const passed = { code: 0, stdout: DRY_RUN_OUTPUT, stderr: "" };

  it("accepts a quiet run with exactly the three bindings", () => {
    expect(dryRunProblems(passed)).toEqual([]);
  });

  it("rejects failures, warnings, and early exits", () => {
    expect(dryRunProblems({ ...passed, code: 1 })).toEqual(["wrangler の dry-run が終了コード 1 で失敗しました"]);
    expect(dryRunProblems({ ...passed, stderr: "▲ [WARNING] Something\n" })).toEqual(["wrangler の dry-run が警告を出しました"]);
    expect(dryRunProblems({ ...passed, stdout: DRY_RUN_OUTPUT.replace("--dry-run: exiting now.", "") })).toEqual(["wrangler の dry-run が最後まで進んでいません"]);
  });

  const expectedBindings = "想定: ASSETS: Assets、LOGIN_RATE_LIMITER: Rate Limit、POCKET_BUCKET: R2 Bucket";

  it.each([
    ["a missing binding", DRY_RUN_OUTPUT.replace(/^env\.ASSETS.*\n/m, ""), "無いもの: ASSETS: Assets / 想定に無い行: 0 件"],
    ["an additional binding", DRY_RUN_OUTPUT.replace(/^env\.ASSETS/m, "env.EXTRA (\"local-value\")       Environment Variable\n$&"), "無いもの: なし / 想定に無い行: 1 件"],
    ["a differently typed binding", DRY_RUN_OUTPUT.replace("R2 Bucket", "KV Namespace"), "無いもの: POCKET_BUCKET: R2 Bucket / 想定に無い行: 1 件"],
    ["no bindings", DRY_RUN_OUTPUT.replace(/^env\..*\n/gm, ""), "無いもの: ASSETS: Assets、LOGIN_RATE_LIMITER: Rate Limit、POCKET_BUCKET: R2 Bucket / 想定に無い行: 0 件"],
  ])("rejects %s", (_label, stdout, shown) => {
    expect(dryRunProblems({ ...passed, stdout })).toEqual([`binding が想定と違います(${expectedBindings} / ${shown})`]);
  });

  it.each([
    ["a hyphenated name", "env.EXTRA-DB (local-value)                   D1 Database"],
    ["a duplicate", "env.ASSETS                                   Assets"],
    ["no type", "env.EXTRA (\"local-value\")"],
    ["a value cut by a line break", "env.EXTRA (\"local-value"],
    ["a value in place of the type", "env.EXTRA  local-value"],
    ["no name", "env."],
  ])("counts every binding row, including one with %s", (_label, row) => {
    const found = dryRunProblems({ ...passed, stdout: DRY_RUN_OUTPUT.replace(/^env\.ASSETS/m, `${row}\n$&`) });
    expect(found).toEqual([`binding が想定と違います(${expectedBindings} / 無いもの: なし / 想定に無い行: 1 件)`]);
  });

  it("never repeats what wrangler printed", () => {
    const noise = "env.TOKEN (\"local-secret-value\")   Environment Variable\n[WARNING] local-secret-value\nenv.local-secret-value  local-secret-value\n";
    const found = dryRunProblems({ code: 7, stdout: noise, stderr: `X [ERROR] "local-secret-value"\n` });
    expect(found).toHaveLength(4);
    expect(found[0]).toBe("wrangler の dry-run が終了コード 7 で失敗しました");
    expect(found.join("\n")).not.toContain("local-secret-value");
    expect(found.join("\n")).not.toContain("TOKEN");
  });
});

describe("bundle archive", () => {
  it("is deterministic and extracts to the same files", async () => {
    const files = validBundle();
    const archive = createTarGz("bunri-pocket-deploy-v1.2.3", files);
    expect(sha256(createTarGz("bunri-pocket-deploy-v1.2.3", new Map([...files].reverse())))).toBe(sha256(archive));
    const directory = await temporaryDirectory();
    await writeFile(join(directory, "bundle.tar.gz"), archive);
    execFileSync("tar", ["-xzf", "bundle.tar.gz"], { cwd: directory });
    expect(hashes(await readBundle(join(directory, "bunri-pocket-deploy-v1.2.3")))).toEqual(hashes(files));
  });

  it("refuses paths that do not fit in the archive format", () => {
    expect(() => createTarGz("bundle", new Map([[`public/${"a".repeat(100)}`, bytes("")]]))).toThrow("パスが長すぎて");
  });
});

describe("bundle script", () => {
  it("parses only the documented arguments", () => {
    expect(parseBundleArgs(["--out", "dist"])).toEqual({ mode: "build", out: "dist", tagCheck: true });
    expect(parseBundleArgs(["--out", "dist", "--no-tag-check"])).toEqual({ mode: "build", out: "dist", tagCheck: false });
    expect(parseBundleArgs(["--no-tag-check", "--out", "dist"])).toEqual({ mode: "build", out: "dist", tagCheck: false });
    expect(parseBundleArgs(["--verify", "bundle"])).toEqual({ mode: "verify", directory: "bundle" });
    for (const args of [[], ["--out"], ["--out", ""], ["--out", "--no-tag-check"], ["--verify"], ["--verify", "a", "--no-tag-check"], ["--out", "a", "--force"], ["--out", "a", "--no-tag-check", "--no-tag-check"]]) {
      expect(() => parseBundleArgs(args)).toThrow("使い方");
    }
  });

  it("builds a directory and an archive from tracked files only", async () => {
    const root = await repository();
    await writeFile(join(root, "public", "untracked.js"), "");
    await writeFile(join(root, ".dev.vars"), "PASSWORD_PEPPER=local-secret-value\n");
    const { out, output } = await build(root);
    expect((await readdir(out)).sort()).toEqual(["bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz"]);
    const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
    expect([...files.keys()].sort()).toEqual(["LICENSE", "index.js", "manifest.json", "public/index.html", "wrangler.jsonc"]);
    const manifest = JSON.parse(text(files.get("manifest.json")));
    expect(manifest.source).toEqual({ tag: null, commit: git(root, "rev-parse", "HEAD") });
    expect(manifest.wrangler.version).toBe("4.127.1");
    expect(output.join("\n")).toContain(sha256(files.get("manifest.json")!));
    await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
  });

  it("writes byte-identical manifests for the same commit in different places", async () => {
    const root = await repository();
    const clone = join(await temporaryDirectory(), "clone");
    git(root, "clone", "--quiet", root, clone);
    await symlink(join(root, "node_modules"), join(clone, "node_modules"));
    const manifests = await Promise.all([root, clone].map(async (place) => {
      const { out } = await build(place);
      return readFile(join(out, "bunri-pocket-deploy-v1.2.3", "manifest.json"), "utf8");
    }));
    expect(manifests[1]).toBe(manifests[0]);
  });

  it("writes the manifest of the committed files with the tag check, the same as without it apart from the tag", async () => {
    const root = await repository();
    git(root, "tag", "v1.2.3");
    const commit = git(root, "rev-parse", "HEAD");
    const committed: BundleFiles = new Map([
      ["index.js", bytes("export default {};\n")],
      ["LICENSE", bytes("MIT License\n")],
      ["wrangler.jsonc", bytes(serializeJson(createDeployConfig(repositoryConfig())))],
      ["public/index.html", bytes("<!doctype html>\n")],
    ]);
    for (const [options, tag] of [[[], "v1.2.3"], [["--no-tag-check"], null]] as const) {
      const { out } = await build(root, [...options]);
      const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
      expect(text(files.get("manifest.json"))).toBe(createManifest({
        version: "1.2.3",
        source: { tag, commit },
        wranglerVersion: "4.127.1",
        nodeMinimum: "22.0.0",
        bundledPackages: [],
        files: committed,
      }));
      files.delete("manifest.json");
      expect(hashes(files)).toEqual(hashes(committed));
    }
  });

  it("rebuilds from the blobs of the commit with the tag check and from a copy of the working tree without it, placing the same files", async () => {
    const root = await repository();
    await symlink("LICENSE", join(root, "license-link"));
    await writeFile(join(root, "src", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "src", "data.bin"), new Uint8Array([0x00, 0xff, 0x0d, 0x0a, 0x80]));
    await writeFile(join(root, "public", "日本語 名.js"), "// $Id$ $Format:%H$\n");
    // 取り出すときに中身を変える指定と、固めるときに除く指定。blob をそのまま取り出せば、どれも効かない。
    await writeFile(join(root, ".gitattributes"), "*.html text eol=crlf\n*.js ident export-subst\nLICENSE export-ignore\n");
    git(root, "-c", "core.safecrlf=false", "add", ".gitattributes", "license-link", "src", "public");
    git(root, "commit", "--quiet", "--message", "sources");
    git(root, "tag", "v1.2.3");

    const places: Record<string, string>[] = [];
    const entry = (cwd: string) => {
      if (cwd !== root) places.push(sourceFiles(cwd));
      return "export default {};\n";
    };
    for (const options of [[], ["--no-tag-check"]]) {
      await runBundle(["--out", await temporaryDirectory(), ...options], dependencies(root, { entry }));
    }
    expect(places).toHaveLength(2);
    expect(places[0]).toEqual(places[1]);
    const { ".dev.vars": _devVars, ...placed } = places[0]!;
    expect(placed).toEqual(sourceFiles(root));
    expect(placed).toMatchObject({
      "license-link": "symlink LICENSE",
      "LICENSE": `file - ${sha256("MIT License\n")}`,
      "src/run.sh": `file x ${sha256("#!/bin/sh\n")}`,
      "public/index.html": `file - ${sha256("<!doctype html>\n")}`,
      "public/日本語 名.js": `file - ${sha256("// $Id$ $Format:%H$\n")}`,
    });
  });

  it("requires a matching tag on HEAD and a clean tree unless the check is disabled", async () => {
    const root = await repository();
    const commit = git(root, "rev-parse", "HEAD");
    expect(() => readSource(root, "1.2.3", true)).toThrow("タグ v1.2.3 がありません");
    git(root, "tag", "v1.2.3");
    expect(readSource(root, "1.2.3", true)).toEqual({ tag: "v1.2.3", commit });

    await writeFile(join(root, "untracked.txt"), "");
    expect(() => readSource(root, "1.2.3", true)).toThrow("commit していない変更");
    await rm(join(root, "untracked.txt"));
    await writeFile(join(root, "LICENSE"), "changed\n");
    expect(() => readSource(root, "1.2.3", true)).toThrow("commit していない変更");
    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out], dependencies(root))).rejects.toThrow("commit していない変更");
    expect(await readdir(out)).toEqual([]);

    git(root, "commit", "--quiet", "--all", "--message", "change");
    expect(() => readSource(root, "1.2.3", true)).toThrow("HEAD を指していません");
    expect(readSource(root, "1.2.3", false)).toEqual({ tag: null, commit: git(root, "rev-parse", "HEAD") });
  });

  it("rejects a tree whose bytes differ from the commit even when Git reports it clean", async () => {
    const root = await repository();
    await symlink("LICENSE", join(root, "license-link"));
    git(root, "add", "license-link");
    git(root, "commit", "--quiet", "--message", "link");
    git(root, "tag", "v1.2.3");
    expect(readSource(root, "1.2.3", true).tag).toBe("v1.2.3");

    const clone = join(await temporaryDirectory(), "clone");
    git(root, "clone", "--quiet", "--config", "core.autocrlf=true", root, clone);
    expect(await readFile(join(clone, "LICENSE"), "utf8")).toBe("MIT License\r\n");
    expect(git(clone, "status", "--porcelain")).toBe("");
    const out = await temporaryDirectory();
    for (const options of [[], ["--no-tag-check"]]) {
      const failure = runBundle(["--out", out, ...options], dependencies(clone));
      await expect(failure).rejects.toThrow(/commit のバイト列と違います: .*LICENSE/);
      await expect(failure).rejects.toThrow("改行の自動変換");
      expect(await readdir(out)).toEqual([]);
    }
    // 未 commit の変更があるファイルだけを除き、ほかの変換は見つける。
    await writeFile(join(clone, "LICENSE"), "changed\r\n");
    expect(() => readSource(clone, "1.2.3", false)).toThrow(/commit のバイト列と違います: (?!.*LICENSE).*public\/index\.html/);

    git(root, "update-index", "--assume-unchanged", "LICENSE");
    await writeFile(join(root, "LICENSE"), "changed\n");
    for (const tagCheck of [true, false]) {
      expect(() => readSource(root, "1.2.3", tagCheck)).toThrow("commit のバイト列と違います: LICENSE\n");
    }
  });

  it("builds from uncommitted changes when the tag check is disabled", async () => {
    const root = await repository();
    for (const name of ["deleted", "staged-deleted", "old-name", "unstaged-old-name"]) await writeFile(join(root, "src", `${name}.ts`), `// ${name}\n`);
    git(root, "add", "src");
    git(root, "commit", "--quiet", "--message", "sources");
    await writeFile(join(root, "LICENSE"), "unstaged\n");
    await writeFile(join(root, "public", "index.html"), "staged\n");
    await writeFile(join(root, "public", "日本語 名.js"), "added\n");
    git(root, "add", "public");
    await rm(join(root, "src", "deleted.ts"));
    git(root, "rm", "--quiet", "src/staged-deleted.ts");
    git(root, "mv", "src/old-name.ts", "src/new-name.ts");
    await rename(join(root, "src", "unstaged-old-name.ts"), join(root, "src", "unstaged-new-name.ts"));
    git(root, "add", "--intent-to-add", "src/unstaged-new-name.ts");

    const { out } = await build(root);
    const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
    expect(text(files.get("LICENSE"))).toBe("unstaged\n");
    expect(text(files.get("public/index.html"))).toBe("staged\n");
    expect(text(files.get("public/日本語 名.js"))).toBe("added\n");
    expect(JSON.parse(text(files.get("manifest.json"))).source).toEqual({ tag: null, commit: git(root, "rev-parse", "HEAD") });
  });

  it.each<[string, boolean]>([
    ["left rewritten", false],
    ["put back during the last dry-run", true],
  ])("writes nothing with the tag check when a tracked asset is rewritten during the first dry-run and %s", async (_label, putBack) => {
    const root = await repository();
    git(root, "tag", "v1.2.3");
    const asset = join(root, "public", "index.html");
    const committed = readFileSync(asset);
    const out = await temporaryDirectory();
    const calls: string[][] = [];
    const fake = {
      stderr: (args: string[]) => {
        const call = calls.push(args);
        if (call === 1) writeFileSync(asset, "rewritten\n");
        // 3 回目は作り直しの dry-run。その後は、元の場所のファイルを読まない。
        if (call === 3 && putBack) writeFileSync(asset, committed);
        return "";
      },
    };
    const failure = runBundle(["--out", out], dependencies(root, fake));
    // 作り直しは commit の中身から行うため、書き換えた中身で作ったものとは一致しない。
    await expect(failure).rejects.toThrow("別の場所で作り直すと、一式が一致しません: public/index.html、manifest.json");
    await expect(failure).rejects.toThrow("作っている間に作業ツリーのファイルを変えたときは、変更が終わってから、もう一度実行します");
    expect(calls).toHaveLength(3);
    expect(await readdir(out)).toEqual([]);
    // 元へ戻した後の作業ツリーは、始めと同じ検査に通る。書き出しの直前の検査だけでは、この変更を見つけられない。
    if (putBack) expect(readSource(root, "1.2.3", true)).toEqual({ tag: "v1.2.3", commit: git(root, "rev-parse", "HEAD") });
  });

  it("writes nothing with the tag check when Git shows another commit's files in place of the tagged commit", async () => {
    const root = await repository();
    git(root, "tag", "v1.2.3");
    const tagged = git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "public", "index.html"), "replaced\n");
    git(root, "commit", "--quiet", "--all", "--message", "replaced");
    // タグの commit を読むと、差し替え先の commit が返るようにする。HEAD とタグは元の commit を指し、作業ツリーは差し替え先の中身のまま。
    git(root, "replace", tagged, "HEAD");
    git(root, "reset", "--quiet", "--soft", tagged);
    expect(readSource(root, "1.2.3", true)).toEqual({ tag: "v1.2.3", commit: tagged });

    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out], dependencies(root))).rejects.toThrow("別の場所で作り直すと、一式が一致しません: public/index.html、manifest.json");
    expect(await readdir(out)).toEqual([]);
  });

  it("writes nothing without the tag check when a tracked asset is rewritten during the first dry-run", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const calls: string[][] = [];
    const fake = {
      stderr: (args: string[]) => {
        if (calls.push(args) === 1) writeFileSync(join(root, "public", "index.html"), "rewritten\n");
        return "";
      },
    };
    const failure = runBundle(["--out", out, "--no-tag-check"], dependencies(root, fake));
    await expect(failure).rejects.toThrow("一式を作っている間にリポジトリの状態が変わったため、何も書き出していません");
    await expect(failure).rejects.toThrow("変わったファイル: public/index.html");
    // 作り直しには作業ツリーの写しを使うため、書き換えた後の中身で比較までは通る。止めるのは、書き出しの直前の検査。
    expect(calls).toHaveLength(3);
    expect(await readdir(out)).toEqual([]);
  });

  it.each<[string, string[], (root: string) => void, string]>([
    ["HEAD moves", ["--no-tag-check"], (root) => { git(root, "commit", "--quiet", "--allow-empty", "--message", "next"); }, "HEAD の commit が、始めに確かめたものと違います"],
    ["a file with uncommitted changes changes again", ["--no-tag-check"], (root) => { writeFileSync(join(root, "LICENSE"), "changed again\n"); }, "変わったファイル: LICENSE"],
    ["a file with uncommitted changes is deleted", ["--no-tag-check"], (root) => { rmSync(join(root, "LICENSE")); }, "変わったファイル: LICENSE"],
    ["HEAD moves away from the tag", [], (root) => { git(root, "commit", "--quiet", "--allow-empty", "--message", "next"); }, "タグ v1.2.3 が HEAD を指していません"],
    ["HEAD and the tag move together", [], (root) => {
      git(root, "commit", "--quiet", "--allow-empty", "--message", "next");
      git(root, "tag", "--force", "v1.2.3");
    }, "HEAD の commit が、始めに確かめたものと違います"],
    ["an untracked file appears", [], (root) => { writeFileSync(join(root, "untracked.txt"), ""); }, "作業ツリーに commit していない変更があります"],
  ])("writes nothing when %s after the last dry-run", async (_label, options, change, reason) => {
    const root = await repository();
    if (options.length === 0) git(root, "tag", "v1.2.3");
    else await writeFile(join(root, "LICENSE"), "changed\n");
    const out = await temporaryDirectory();
    let calls = 0;
    // 3 回目は作り直しの dry-run。その後は、元の場所のファイルを読まない。
    const fake = { stderr: () => { if (++calls === 3) change(root); return ""; } };
    const failure = runBundle(["--out", out, ...options], dependencies(root, fake));
    await expect(failure).rejects.toThrow("一式を作っている間にリポジトリの状態が変わったため、何も書き出していません");
    await expect(failure).rejects.toThrow(reason);
    expect(calls).toBe(3);
    expect(await readdir(out)).toEqual([]);
  });

  it("uses the repository at the root, and leaves alone the one that inherited Git variables point at", async () => {
    const other = await repository();
    const gitDirectory = join(other, ".git");
    const observe = () => ({
      index: sha256(readFileSync(join(gitDirectory, "index"))),
      staged: git(other, "ls-files", "--stage"),
      refs: git(other, "for-each-ref"),
      files: readdirSync(other).sort(),
    });
    const before = observe();
    vi.stubEnv("GIT_DIR", gitDirectory);
    vi.stubEnv("GIT_WORK_TREE", other);
    vi.stubEnv("GIT_INDEX_FILE", join(gitDirectory, "index"));
    vi.stubEnv("GIT_OBJECT_DIRECTORY", join(gitDirectory, "objects"));
    vi.stubEnv("GIT_COMMON_DIR", gitDirectory);

    const root = await repository();
    await writeFile(join(root, "public", "added.js"), "added\n");
    git(root, "add", "public/added.js");
    git(root, "commit", "--quiet", "--message", "added");
    git(root, "tag", "v1.2.3");
    const commit = git(root, "rev-parse", "HEAD");
    for (const [options, tag] of [[[], "v1.2.3"], [["--no-tag-check"], null]] as const) {
      const { out } = await build(root, [...options]);
      const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
      expect([...files.keys()]).toContain("public/added.js");
      expect(JSON.parse(text(files.get("manifest.json"))).source).toEqual({ tag, commit });
    }

    vi.unstubAllEnvs();
    expect(git(other, "rev-parse", "HEAD")).not.toBe(commit);
    expect(observe()).toEqual(before);
  });

  it("drops the variables that point Git at another repository or change how it is read, and keeps the rest", () => {
    // Git の版によって増減する一覧(git rev-parse --local-env-vars)には頼らず、除くものを固定で確かめる。
    const names = [
      "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_IMPLICIT_WORK_TREE",
      "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
    ];
    const environment = Object.fromEntries([...names, "PATH", "HOME", "GIT_CONFIG_GLOBAL"].map((name) => [name, "value"]));
    expect(gitEnvironment(environment)).toEqual({ PATH: "value", HOME: "value", GIT_CONFIG_GLOBAL: "value" });
    expect(environment.GIT_DIR).toBe("value");
  });

  it("stages test files regardless of the Git excludes of the person running the tests", async () => {
    const home = await temporaryDirectory();
    const excludes = join(home, "excludes");
    await writeFile(excludes, ".env*\n");
    await writeFile(join(home, ".gitconfig"), `[core]\n\texcludesFile = ${excludes}\n`);
    // 設定が無いときに Git が読む既定の場所。
    for (const directory of [join(home, "git"), join(home, ".config", "git")]) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "ignore"), ".env*\n");
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", home);
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_SYSTEM", join(home, ".gitconfig"));

    const root = await repository();
    await writeFile(join(root, "public", ".env.local"), "");
    git(root, "add", "public/.env.local");
    expect(git(root, "ls-files", "public")).toBe("public/.env.local\npublic/index.html");
  });

  it("tells wrangler not to write log files", async () => {
    const root = await repository();
    const record = join(await temporaryDirectory(), "environments.jsonl");
    await mkdir(join(root, "node_modules", "wrangler", "bin"), { recursive: true });
    await writeFile(join(root, "node_modules", "wrangler", "bin", "wrangler.js"), `const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.env) + "\\n");
const outdir = process.argv.indexOf("--outdir");
if (outdir !== -1) {
  mkdirSync(process.argv[outdir + 1], { recursive: true });
  writeFileSync(join(process.argv[outdir + 1], "index.js"), "export default {};\\n");
}
process.stdout.write(${JSON.stringify(DRY_RUN_OUTPUT)});
`);
    // 親で有効にしていても、子には無効として渡る。
    vi.stubEnv("WRANGLER_WRITE_LOGS", "true");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const out = await temporaryDirectory();
    expect(await main(["--out", out, "--no-tag-check"], root)).toBe(0);
    expect(await main(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], root)).toBe(0);

    const environments = (await readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
    // Worker 本体のビルド、一式の写し、作り直し、--verify の写し。
    expect(environments).toHaveLength(4);
    for (const environment of environments) expect(environment.WRANGLER_WRITE_LOGS).toBe("false");
  });

  it("records the tag when an annotated tag matches", async () => {
    const root = await repository();
    git(root, "tag", "--annotate", "--message", "release", "v1.2.3");
    const { out } = await build(root, []);
    expect(JSON.parse(await readFile(join(out, "bunri-pocket-deploy-v1.2.3", "manifest.json"), "utf8")).source.tag).toBe("v1.2.3");
  });

  it.each<[string, Partial<FakeWrangler>, string]>([
    ["the build location", { entry: (cwd) => `// ${cwd}/src/index.ts\n` }, "絶対パス"],
    ["a third-party package", { entry: () => "// node_modules/example/index.js\n" }, "許可リストに無いパッケージ"],
    ["local secret values", { entry: (cwd) => `// ${readFileSync(join(cwd, ".dev.vars"), "utf8").split("=")[1]}` }, "一致しません: index.js"],
  ])("writes nothing when the Worker contains %s", async (_label, fake, message) => {
    const root = await repository();
    await writeFile(join(root, ".dev.vars"), "PASSWORD_PEPPER=local-secret-value\n");
    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out, "--no-tag-check"], dependencies(root, fake))).rejects.toThrow(message);
    expect(await readdir(out)).toEqual([]);
  });

  it.each<[string, JsonObject]>([
    ["vars", { vars: { TOKEN: "local-secret-value" } }],
    ["account_id", { account_id: "local-secret-value" }],
    ["route", { route: "local-secret-value" }],
    ["routes", { routes: ["local-secret-value"] }],
    ["env", { env: { production: { vars: { TOKEN: "local-secret-value" } } } }],
    ["build", { build: { command: "echo local-secret-value" } }],
    ["unsafe", { unsafe: { metadata: { token: "local-secret-value" } } }],
    ["unknown_key", { unknown_key: "local-secret-value" }],
    ["secrets.unknown_key", { secrets: { required: ["SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"], unknown_key: "local-secret-value" } }],
    ["assets.unknown_key", { assets: { directory: "./public", binding: "ASSETS", run_worker_first: ["/api/*"], unknown_key: "local-secret-value" } }],
    ["ratelimits[0].unknown_key", { ratelimits: [{ name: "LOGIN_RATE_LIMITER", namespace_id: "1001", simple: { limit: 20, period: 10 }, unknown_key: "local-secret-value" }] }],
    ["ratelimits[0].simple.unknown_key", { ratelimits: [{ name: "LOGIN_RATE_LIMITER", namespace_id: "1001", simple: { limit: 20, period: 10, unknown_key: "local-secret-value" } }] }],
  ])("stops before running wrangler when a config has %s", async (key, change) => {
    const root = await repository();
    const calls: string[][] = [];
    const fake = { stderr: (args: string[]) => { calls.push(args); return ""; } };
    const failure = (args: string[]) => runBundle(args, dependencies(root, fake)).then(() => "", (error: Error) => error.message);

    await writeFile(join(root, "wrangler.jsonc"), serializeJson({ ...repositoryConfig(), ...change }));
    const out = await temporaryDirectory();
    const messages = [await failure(["--out", out, "--no-tag-check"])];
    expect(await readdir(out)).toEqual([]);

    const directory = await writeFiles(withFile("wrangler.jsonc", serializeJson({ ...createDeployConfig(repositoryConfig()), ...change })));
    messages.push(await failure(["--verify", directory]));

    for (const message of messages) {
      expect(message).toContain(`wrangler.jsonc に ${key} を含められません`);
      expect(message).not.toContain("local-secret-value");
    }
    expect(calls).toEqual([]);
  });

  it.each([
    ["an unquoted value", "{ \"vars\": local-secret-value }"],
    ["a trailing value", "{} local-secret-value"],
    ["a comment", "{ // local-secret-value\n}"],
  ])("reports only the path when wrangler.jsonc is broken by %s", async (_label, content) => {
    const root = await repository();
    const path = join(root, "wrangler.jsonc");
    await writeFile(path, content);
    const calls: string[][] = [];
    const fake = { stderr: (args: string[]) => { calls.push(args); return ""; } };
    const out = await temporaryDirectory();
    const error = await runBundle(["--out", out, "--no-tag-check"], dependencies(root, fake)).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toBe(`厳密な JSON として読めません: ${path}`);
    expect(error?.cause).toBeUndefined();
    expect(calls).toEqual([]);
    expect(await readdir(out)).toEqual([]);
  });

  it.each<[string, string]>([
    ["fails", `process.stdout.write('env.TOKEN ("local-secret-value")   Environment Variable\\n');
process.stderr.write('X [ERROR] Expected "assets.run_worker_first" to be an array but got "local-secret-value"\\n');
process.exit(3);`],
    ["warns and shows an additional binding", `process.stdout.write(${JSON.stringify(DRY_RUN_OUTPUT.replace(/^env\.ASSETS/m, "env.TOKEN (\"local-secret-value\")   Environment Variable\n$&"))});
process.stderr.write('[WARNING] local-secret-value\\n');`],
    ["prints a value where a binding type belongs", `process.stdout.write(${JSON.stringify(DRY_RUN_OUTPUT.replace(/^env\.ASSETS/m, "env.local-secret-value  local-secret-value\n$&"))});`],
  ])("shows the stage and the failed checks but nothing that wrangler printed, when the dry-run %s", async (label, script) => {
    const root = await repository();
    await mkdir(join(root, "node_modules", "wrangler", "bin"), { recursive: true });
    await writeFile(join(root, "node_modules", "wrangler", "bin", "wrangler.js"), script);
    const out = await temporaryDirectory();
    const directory = await writeFiles(validBundle());

    // 既定の出力先(console)と、それを通らない書き込みの両方を集める。
    const printed: string[] = [];
    const record = (...values: unknown[]) => {
      printed.push(values.map((value) => (value instanceof Uint8Array ? text(value) : String(value))).join(" "));
      return true;
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);
    vi.spyOn(process.stdout, "write").mockImplementation(record);
    vi.spyOn(process.stderr, "write").mockImplementation(record);
    const codes = [await main(["--out", out, "--no-tag-check"], root), await main(["--verify", directory], root)];
    vi.restoreAllMocks();

    expect(codes).toEqual([1, 1]);
    expect(printed).toHaveLength(2);
    expect(printed[0]).toContain("Worker 本体のビルドに失敗しました:");
    expect(printed[1]).toContain("一式の写しでの dry-runに失敗しました:");
    for (const message of printed) {
      expect(message).not.toContain("local-secret-value");
      expect(message).not.toContain("TOKEN");
      expect(message).toContain("npx wrangler deploy --dry-run");
      const checks = message.split("\n").filter((line) => line.startsWith("- "));
      if (label === "fails") {
        expect(checks).toEqual([
          "- wrangler の dry-run が終了コード 3 で失敗しました",
          "- wrangler の dry-run が最後まで進んでいません",
          "- binding が想定と違います(想定: ASSETS: Assets、LOGIN_RATE_LIMITER: Rate Limit、POCKET_BUCKET: R2 Bucket / 無いもの: ASSETS: Assets、LOGIN_RATE_LIMITER: Rate Limit、POCKET_BUCKET: R2 Bucket / 想定に無い行: 1 件)",
        ]);
      } else {
        expect(checks).toEqual([
          ...(label.startsWith("warns") ? ["- wrangler の dry-run が警告を出しました"] : []),
          "- binding が想定と違います(想定: ASSETS: Assets、LOGIN_RATE_LIMITER: Rate Limit、POCKET_BUCKET: R2 Bucket / 無いもの: なし / 想定に無い行: 1 件)",
        ]);
      }
    }
    expect(await readdir(out)).toEqual([]);
  });

  it("rejects a local secret file among the assets before running wrangler, both when building and when verifying", async () => {
    const root = await repository();
    await writeFile(join(root, "public", ".env.local"), "TOKEN=local-secret-value\n");
    git(root, "add", "public/.env.local");
    git(root, "commit", "--quiet", "--message", "env");
    git(root, "tag", "v1.2.3");
    const calls: string[][] = [];
    const fake = { stderr: (args: string[]) => { calls.push(args); return ""; } };
    const failure = (args: string[]) => runBundle(args, dependencies(root, fake)).then(() => "", (error: Error) => error.message);

    // manifest の SHA-256 と大きさは実体と合っていて、問題は置いてあるファイルだけ。
    const bundle = withFile("public/.env.local", "TOKEN=local-secret-value\n");
    expect(problems(bundle)).toEqual(["一式に含められないファイルです: public/.env.local"]);
    const out = await temporaryDirectory();
    const messages = [
      await failure(["--out", out]),
      await failure(["--out", out, "--no-tag-check"]),
      await failure(["--verify", await writeFiles(bundle)]),
    ];
    expect(messages).toEqual([
      "一式に入れるファイルの検査に失敗しました:\n- 一式に含められないファイルです: public/.env.local",
      "一式に入れるファイルの検査に失敗しました:\n- 一式に含められないファイルです: public/.env.local",
      "一式の検査に失敗しました:\n- 一式に含められないファイルです: public/.env.local",
    ]);
    expect(calls).toEqual([]);
    expect(await readdir(out)).toEqual([]);
  });

  it("does not copy local secret files when rebuilding elsewhere", async () => {
    const root = await repository();
    const secretFiles = [
      ".env", ".env.local", ".env.production.local", ".dev.vars", ".dev.vars.staging", "src/.env",
      ".dev.vars.example", ".env.example", ".env.local.example",
    ];
    for (const path of secretFiles) await writeFile(join(root, path), "PASSWORD_PEPPER=local-secret-value\n");
    git(root, "add", "--force", ".env", ".dev.vars.staging");
    const copies: { files: string[]; devVars: string }[] = [];
    const entry = (cwd: string) => {
      if (cwd !== root) {
        const files = [...readdirSync(cwd), ...readdirSync(join(cwd, "src")).map((name) => `src/${name}`)];
        copies.push({
          files: files.filter((path) => /\.(env|dev\.vars)/.test(path)).sort(),
          devVars: readFileSync(join(cwd, ".dev.vars"), "utf8"),
        });
      }
      return "export default {};\n";
    };
    await runBundle(["--out", await temporaryDirectory(), "--no-tag-check"], dependencies(root, { entry }));
    expect(copies).toEqual([{
      files: [".dev.vars"],
      devVars: "SETUP_TOKEN_HASH=reproducibility-check\nPASSWORD_PEPPER=reproducibility-check\nSESSION_HMAC_KEY=reproducibility-check\n",
    }]);
  });

  it("writes nothing when the dry-run of the finished bundle warns", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const fake = { stderr: (args: string[]) => (args.includes("--name") ? "[WARNING] Something\n" : "") };
    await expect(runBundle(["--out", out, "--no-tag-check"], dependencies(root, fake))).rejects.toThrow("一式の写しでの dry-run");
    expect(await readdir(out)).toEqual([]);
  });

  it("writes nothing when the archive cannot be assembled", async () => {
    const root = await repository();
    const path = `public/${"a".repeat(100)}.js`;
    await writeFile(join(root, path), "");
    git(root, "add", path);
    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out, "--no-tag-check"], dependencies(root))).rejects.toThrow("パスが長すぎて");
    expect(await readdir(out)).toEqual([]);
  });

  it.each([
    ["a file of the bundle", "bunri-pocket-deploy-v1.2.3/public/index.html"],
    ["the archive", "bunri-pocket-deploy-v1.2.3.tar.gz"],
  ])("removes what it wrote when writing %s fails, and can be run again", async (_label, path) => {
    const root = await repository();
    const existing = await temporaryDirectory();
    await writeFile(join(existing, "keep.txt"), "keep");
    const created = join(await temporaryDirectory(), "nested", "out");
    for (const [out, kept] of [[existing, ["keep.txt"]], [created, []]] as const) {
      const run = () => runBundle(["--out", out, "--no-tag-check"], dependencies(root));
      disk.fullAt = path;
      await expect(run()).rejects.toThrow("ENOSPC: no space left on device");
      expect(await readdir(out)).toEqual(kept);

      disk.fullAt = undefined;
      await run();
      await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
      expect((await readdir(out)).sort()).toEqual(["bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz", ...kept]);
    }
  });

  it.each(["bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz"])("leaves nothing under the final names when moving %s into place fails, and can be run again", async (name) => {
    const root = await repository();
    const out = await temporaryDirectory();
    const run = () => runBundle(["--out", out, "--no-tag-check"], dependencies(root));
    disk.failRenameTo = join(out, name);
    await expect(run()).rejects.toThrow("EIO: i/o error, rename");
    expect(await readdir(out)).toEqual([]);

    disk.failRenameTo = undefined;
    await run();
    await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
    expect((await readdir(out)).sort()).toEqual(["bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz"]);
  });

  it("writes everything under a temporary name first, so an interrupted run leaves nothing under the final names and can be run again", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    // 書き出しの途中で中断された実行が残すもの。
    const leftover = ".bunri-pocket-deploy-v1.2.3.tmp-abc123";
    await mkdir(join(out, leftover, "bunri-pocket-deploy-v1.2.3"), { recursive: true });
    await writeFile(join(out, leftover, "bunri-pocket-deploy-v1.2.3", "index.js"), "partial");

    // 出力先への書き込みのたびに、その時点で出力先に有る名前を控える。
    const seen: string[][] = [];
    disk.beforeWrite = (path) => { if (path.startsWith(`${out}/`)) seen.push(readdirSync(out)); };
    await runBundle(["--out", out, "--no-tag-check"], dependencies(root));
    disk.beforeWrite = undefined;

    // 一式の 5 つのファイルと固めたものを書く間、出力先に有るのは一時名のものだけ。
    expect(seen).toHaveLength(6);
    for (const names of seen) {
      expect(names).toHaveLength(2);
      for (const name of names) expect(name).toMatch(/^\.bunri-pocket-deploy-v1\.2\.3\.tmp-/);
    }
    expect((await readdir(out)).sort()).toEqual([leftover, "bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz"]);
    expect(await readFile(join(out, leftover, "bunri-pocket-deploy-v1.2.3", "index.js"), "utf8")).toBe("partial");
    await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
  });

  it.each(["bunri-pocket-deploy-v1.2.3", "bunri-pocket-deploy-v1.2.3.tar.gz"])("keeps %s when something else creates it during the build", async (name) => {
    const root = await repository();
    const out = await temporaryDirectory();
    const other = name.endsWith(".tar.gz") ? join(out, name) : join(out, name, "other.txt");
    const fake = {
      stderr: () => {
        mkdirSync(dirname(other), { recursive: true });
        writeFileSync(other, "other");
        return "";
      },
    };
    await expect(runBundle(["--out", out, "--no-tag-check"], dependencies(root, fake))).rejects.toThrow(`既にあるため、上書きしません: ${join(out, name)}`);
    expect(await readdir(out)).toEqual([name]);
    expect(await readFile(other, "utf8")).toBe("other");
  });

  it("never overwrites an existing bundle", async () => {
    const root = await repository();
    const { out } = await build(root);
    await expect(runBundle(["--out", out, "--no-tag-check"], dependencies(root))).rejects.toThrow("上書きしません");
  });

  it("requires the installed wrangler to match package.json and the verified bundle", async () => {
    const root = await repository();
    const { out } = await build(root);
    await writeFile(join(root, "node_modules", "wrangler", "package.json"), JSON.stringify({ version: "4.128.0", engines: { node: ">=22.0.0" } }));
    await expect(build(root)).rejects.toThrow("package.json の指定");
    await expect(runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root))).rejects.toThrow("wrangler 4.127.1 用");
  });

  it("requires node.minimum to match the installed wrangler when verifying", async () => {
    const root = await repository();
    const directory = join((await build(root)).out, "bunri-pocket-deploy-v1.2.3");
    const path = join(directory, "manifest.json");
    await writeFile(path, (await readFile(path, "utf8")).replace("22.0.0", "20.0.0"));
    await expect(runBundle(["--verify", directory], dependencies(root))).rejects.toThrow("node.minimum は 20.0.0 ですが、wrangler 4.127.1 が求める下限は 22.0.0 です");
  });

  it("detects modified bundles, symbolic links, and empty directories when verifying", async () => {
    const root = await repository();
    const directory = join((await build(root)).out, "bunri-pocket-deploy-v1.2.3");
    const verify = () => runBundle(["--verify", directory], dependencies(root));
    await writeFile(join(directory, "index.js"), "export default 1;\n");
    await expect(verify()).rejects.toThrow("SHA-256 が manifest.json と違います: index.js");
    await symlink("index.js", join(directory, "link.js"));
    await expect(verify()).rejects.toThrow("通常のファイルではないものがあります: link.js");
    await rm(join(directory, "link.js"));
    await mkdir(join(directory, "empty"));
    await expect(verify()).rejects.toThrow("空のディレクトリがあります: empty");
  });
});

interface FakeWrangler {
  entry(cwd: string): string;
  stderr(args: string[]): string;
}

/** 本物の wrangler の代わりに、ソースから index.js を書き、決まった出力を返す。 */
function dependencies(root: string, fake: Partial<FakeWrangler> = {}, output: string[] = []): BundleDependencies {
  return {
    root,
    home: dirname(root),
    output: (message) => { output.push(message); },
    wrangler: (args, { cwd }) => {
      // どの dry-run にも空の --env-file を渡し、cwd の .env と .env.local を読ませない。
      expect(args.slice(0, 3)).toEqual(["deploy", "--dry-run", "--env-file"]);
      expect(readFileSync(args[3]!, "utf8")).toBe("");
      expect(args.slice(4, 6)).toEqual(["--config", join(cwd, "wrangler.jsonc")]);
      if (args[6] === "--outdir") {
        const entry = fake.entry?.(cwd) ?? readFileSync(join(cwd, "src", "index.ts"), "utf8");
        mkdirSync(args[7]!, { recursive: true });
        writeFileSync(join(args[7]!, "index.js"), entry);
        writeFileSync(join(args[7]!, "index.js.map"), "{}");
      } else {
        expect(args.slice(6)).toEqual(["--name", "bunri-pocket"]);
      }
      return { code: 0, stdout: DRY_RUN_OUTPUT, stderr: fake.stderr?.(args) ?? "" };
    },
  };
}

/** 一式の中身を、新しいディレクトリに書く。 */
async function writeFiles(files: BundleFiles): Promise<string> {
  const directory = await temporaryDirectory();
  for (const [path, content] of files) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  return directory;
}

async function build(root: string, options = ["--no-tag-check"]): Promise<{ out: string; output: string[] }> {
  const out = join(await temporaryDirectory(), "out");
  const output: string[] = [];
  await runBundle(["--out", out, ...options], dependencies(root, {}, output));
  return { out, output };
}

async function repository(): Promise<string> {
  const root = join(await temporaryDirectory(), "repository");
  const files: Record<string, string> = {
    ".gitignore": "node_modules/\n.dev.vars\n",
    "LICENSE": "MIT License\n",
    "package.json": JSON.stringify({ version: "1.2.3", devDependencies: { wrangler: "4.127.1" } }),
    "public/index.html": "<!doctype html>\n",
    "src/index.ts": "export default {};\n",
    "wrangler.jsonc": repositoryConfigText,
    "node_modules/wrangler/package.json": JSON.stringify({ version: "4.127.1", engines: { node: ">=22.0.0" } }),
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  git(root, "init", "--quiet");
  git(root, "add", ".gitignore", "LICENSE", "package.json", "public", "src", "wrangler.jsonc");
  git(root, "commit", "--quiet", "--message", "initial");
  return root;
}

/**
 * 実行する人の Git の設定(署名、フック、除外)と、親から渡されたリポジトリの指定に左右されないようにする。
 * 除外は、設定のファイルを読ませないだけでは既定の場所(~/.config/git/ignore)のものが残るため、core.excludesFile でも外す。
 */
function git(root: string, ...args: string[]): string {
  const config = [
    "user.name=test", "user.email=test@example.invalid", "commit.gpgsign=false", "tag.gpgsign=false", "core.hooksPath=/dev/null",
    `core.excludesFile=${devNull}`,
  ];
  return execFileSync("git", [...config.flatMap((value) => ["-c", value]), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
  }).trim();
}

/** ソースを置いた場所の全ファイルの、種類、実行権限の有無、中身。node_modules と .git は除く。 */
function sourceFiles(directory: string, prefix = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(join(directory, prefix))) {
    const path = prefix === "" ? name : `${prefix}/${name}`;
    if (path === "node_modules" || path === ".git") continue;
    const stats = lstatSync(join(directory, path));
    if (stats.isDirectory()) Object.assign(found, sourceFiles(directory, path));
    else if (stats.isSymbolicLink()) found[path] = `symlink ${readlinkSync(join(directory, path))}`;
    else found[path] = `file ${(stats.mode & 0o100) === 0 ? "-" : "x"} ${sha256(readFileSync(join(directory, path)))}`;
  }
  return found;
}

function hashes(files: BundleFiles): Record<string, string> {
  return Object.fromEntries([...files].map(([path, content]): [string, string] => [path, sha256(content)]).sort());
}
