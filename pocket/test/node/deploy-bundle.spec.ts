import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gitEnvironment,
  main,
  parseBundleArgs,
  readBundle,
  runBundle,
  type BundleDependencies,
} from "../../scripts/build-deploy-bundle";
import {
  ALLOWED_BUNDLED_PACKAGES,
  bundleProblems,
  createDeployConfig,
  createManifest,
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
  /** 作業ツリーのファイルを写す直前に呼ぶ。 */
  beforeCopy: undefined as (() => void) | undefined,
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
  const cp: typeof original.cp = async (from, to, options) => {
    disk.beforeCopy?.();
    return original.cp(from, to, options);
  };
  return { ...original, writeFile, rename, cp };
});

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
  Object.assign(disk, { fullAt: undefined, failRenameTo: undefined, beforeWrite: undefined, beforeCopy: undefined });
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function manifestInput(files: BundleFiles, bundledPackages: BundledPackage[] = []) {
  return {
    version: "1.2.3",
    wranglerVersion: "4.177.0",
    nodeMinimum: "22.19.0",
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
  "wrangler": {
    "version": "4.177.0"
  },
  "node": {
    "minimum": "22.19.0"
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
    expect(minimumNodeVersion(">=22.19.0")).toBe("22.19.0");
    for (const value of [">=22", "^22.19.0", ">=22.19.0 <25", undefined]) expect(() => minimumNodeVersion(value)).toThrow("engines.node");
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
    ["app.version", { app: { name: "bunri-pocket", version: "1.2" } }, "app.version"],
    ["wrangler.version", { wrangler: {} }, "wrangler.version"],
    ["node.minimum", { node: { minimum: ">=22" } }, "node.minimum"],
    ["files", { files: {} }, "files"],
    ["a fixed value", { entry: "main.js" }, "項目、並び、書式"],
    ["an unknown field", { built_at: "2026-01-01" }, "項目、並び、書式"],
    ["record of where it was built from", { source: { tag: "v1.2.3", commit: "a".repeat(40) } }, "項目、並び、書式"],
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

describe("bundle script", () => {
  it("parses only the documented arguments", () => {
    expect(parseBundleArgs(["--out", "dist"])).toEqual({ mode: "build", out: "dist" });
    expect(parseBundleArgs(["--check", "bundle"])).toEqual({ mode: "check", directory: "bundle" });
    expect(parseBundleArgs(["--verify", "bundle"])).toEqual({ mode: "verify", directory: "bundle" });
    for (const args of [
      [], ["dist"], ["--out"], ["--out", ""], ["--out", "--check"], ["--check"], ["--check", ""], ["--verify"],
      ["--out", "a", "--force"], ["--out", "a", "--check", "b"], ["--force", "a"],
    ]) {
      expect(() => parseBundleArgs(args)).toThrow("使い方");
    }
  });

  it("builds a directory, and nothing else, from tracked files only", async () => {
    const root = await repository();
    await writeFile(join(root, "public", "untracked.js"), "");
    await writeFile(join(root, ".dev.vars"), "PASSWORD_PEPPER=local-secret-value\n");
    const { out, output } = await build(root);
    expect(await readdir(out)).toEqual(["bunri-pocket-deploy-v1.2.3"]);
    const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
    expect([...files.keys()].sort()).toEqual(["LICENSE", "index.js", "manifest.json", "public/index.html", "wrangler.jsonc"]);
    const manifest = JSON.parse(text(files.get("manifest.json")));
    expect(manifest).not.toHaveProperty("source");
    expect(manifest.wrangler.version).toBe("4.177.0");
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

  it("writes the manifest of the committed files when nothing has been changed", async () => {
    const root = await repository();
    const committed: BundleFiles = new Map([
      ["index.js", bytes("export default {};\n")],
      ["LICENSE", bytes("MIT License\n")],
      ["wrangler.jsonc", bytes(serializeJson(createDeployConfig(repositoryConfig())))],
      ["public/index.html", bytes("<!doctype html>\n")],
    ]);
    const { out } = await build(root);
    const files = await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"));
    expect(text(files.get("manifest.json"))).toBe(createManifest(manifestInput(committed)));
    files.delete("manifest.json");
    expect(hashes(files)).toEqual(hashes(committed));
  });

  it("builds from two copies that have the same files as the working tree", async () => {
    const root = await repository();
    await symlink("LICENSE", join(root, "license-link"));
    await writeFile(join(root, "src", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "src", "data.bin"), new Uint8Array([0x00, 0xff, 0x0d, 0x0a, 0x80]));
    await writeFile(join(root, "public", "日本語 名.js"), "// $Id$ $Format:%H$\n");
    // 取り出すときに中身を変える指定と、固めるときに除く指定。作業ツリーを写すだけなら、どれも効かない。
    await writeFile(join(root, ".gitattributes"), "*.html text eol=crlf\n*.js ident export-subst\nLICENSE export-ignore\n");
    git(root, "-c", "core.safecrlf=false", "add", ".gitattributes", "license-link", "src", "public");
    git(root, "commit", "--quiet", "--message", "sources");

    const places: { cwd: string; files: Record<string, string> }[] = [];
    const entry = (cwd: string) => {
      places.push({ cwd, files: sourceFiles(cwd) });
      return "export default {};\n";
    };
    await runBundle(["--out", await temporaryDirectory()], dependencies(root, { entry }));
    expect(places).toHaveLength(2);
    // 深さも違えば、写しから node_modules までの相対パスが混ざっても差が出る。
    expect(places[0]!.cwd.split("/").length).not.toBe(places[1]!.cwd.split("/").length);
    const [placed, rebuilt] = places.map(({ files: { ".dev.vars": _devVars, ...files } }) => files);
    expect(placed).toEqual(sourceFiles(root));
    expect(rebuilt).toEqual(placed);
    expect(placed).toMatchObject({
      "license-link": "symlink LICENSE",
      "LICENSE": `file - ${sha256("MIT License\n")}`,
      "src/run.sh": `file x ${sha256("#!/bin/sh\n")}`,
      "public/index.html": `file - ${sha256("<!doctype html>\n")}`,
      "public/日本語 名.js": `file - ${sha256("// $Id$ $Format:%H$\n")}`,
    });
  });

  it("looks only at its own directory when that is not the top of the Git repository", async () => {
    const root = await repository("pocket");
    const top = dirname(root);
    await writeFile(join(top, "README.md"), "top\n");
    // 中と外に同じ相対パスのファイルを置き、取り違えれば分かるようにする。
    await writeFile(join(top, "LICENSE"), "License of the top\n");
    git(top, "add", "README.md", "LICENSE");
    git(top, "commit", "--quiet", "--message", "top");
    const manifest = async () => readFile(join((await build(root)).out, "bunri-pocket-deploy-v1.2.3", "manifest.json"), "utf8");
    const committed = await manifest();

    await writeFile(join(top, "README.md"), "changed\n");
    await writeFile(join(top, "LICENSE"), "changed outside\n");
    await writeFile(join(top, "untracked.txt"), "");
    expect(await manifest()).toBe(committed);

    await writeFile(join(root, "LICENSE"), "changed inside\n");
    // 外に同じ相対パスの変更が無いファイル。最上位からのパスのまま比べると、変更があると分からずに失敗する。
    await writeFile(join(root, "public", "index.html"), "changed only inside\n");
    await writeFile(join(root, "public", "added.js"), "added\n");
    git(root, "add", "public/added.js");
    const files = await readBundle(join((await build(root)).out, "bunri-pocket-deploy-v1.2.3"));
    expect(text(files.get("LICENSE"))).toBe("changed inside\n");
    expect(text(files.get("public/index.html"))).toBe("changed only inside\n");
    expect(text(files.get("public/added.js"))).toBe("added\n");
    expect([...files.keys()].sort()).toEqual(["LICENSE", "index.js", "manifest.json", "public/added.js", "public/index.html", "wrangler.jsonc"]);

    // 外の変更は作っている間に起きても無関係で、中の変更は root からのパスで示す。
    const change = (path: string) => {
      let calls = 0;
      return { stderr: () => { if (++calls === 3) writeFileSync(path, "changed again\n"); return ""; } };
    };
    await runBundle(["--out", await temporaryDirectory()], dependencies(root, change(join(top, "LICENSE"))));
    await expect(runBundle(["--out", await temporaryDirectory()], dependencies(root, change(join(root, "LICENSE"))))).rejects.toThrow(/変わったファイル: LICENSE$/);
  });

  it("finds converted bytes when it is not at the top of the Git repository", async () => {
    const root = await repository("pocket");
    const top = dirname(root);
    await writeFile(join(top, "LICENSE"), "License of the top\n");
    git(top, "add", "LICENSE");
    git(top, "commit", "--quiet", "--message", "top");
    git(root, "update-index", "--assume-unchanged", "LICENSE");
    await writeFile(join(root, "LICENSE"), "changed\n");
    await expect(build(root)).rejects.toThrow("commit のバイト列と違います: LICENSE\n");
    // 外の同じ相対パスに未 commit の変更があっても、見逃さない。
    await writeFile(join(top, "LICENSE"), "changed outside\n");
    await expect(build(root)).rejects.toThrow("commit のバイト列と違います: LICENSE\n");
  });

  it("rejects a tree whose bytes differ from the commit even when Git reports it clean", async () => {
    const root = await repository();
    await symlink("LICENSE", join(root, "license-link"));
    git(root, "add", "license-link");
    git(root, "commit", "--quiet", "--message", "link");
    await build(root);

    const clone = join(await temporaryDirectory(), "clone");
    git(root, "clone", "--quiet", "--config", "core.autocrlf=true", root, clone);
    expect(await readFile(join(clone, "LICENSE"), "utf8")).toBe("MIT License\r\n");
    expect(git(clone, "status", "--porcelain")).toBe("");
    const out = await temporaryDirectory();
    const failure = runBundle(["--out", out], dependencies(clone));
    await expect(failure).rejects.toThrow(/commit のバイト列と違います: .*LICENSE/);
    await expect(failure).rejects.toThrow("改行の自動変換");
    expect(await readdir(out)).toEqual([]);
    // 未 commit の変更があるファイルだけを除き、ほかの変換は見つける。
    await writeFile(join(clone, "LICENSE"), "changed\r\n");
    await expect(build(clone)).rejects.toThrow(/commit のバイト列と違います: (?!.*LICENSE).*public\/index\.html/);

    git(root, "update-index", "--assume-unchanged", "LICENSE");
    await writeFile(join(root, "LICENSE"), "changed\n");
    await expect(build(root)).rejects.toThrow("commit のバイト列と違います: LICENSE\n");
  });

  it("builds from uncommitted changes", async () => {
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
  });

  it("can take in a change that is put back before the build ends, which --check finds", async () => {
    const root = await repository();
    const asset = join(root, "public", "index.html");
    const committed = readFileSync(asset);
    // 始めの検査の後、1 回目の写しを作る前に書き換える。
    disk.beforeCopy = () => { writeFileSync(asset, "rewritten\n"); };
    let calls = 0;
    const fake = {
      stderr: () => {
        // 3 回目は作り直しの dry-run。2 回目の写しはもう有り、この後に残るのは、始めと同じかを確かめる検査だけ。
        if (++calls === 3) writeFileSync(asset, committed);
        return "";
      },
    };
    const out = await temporaryDirectory();
    await runBundle(["--out", out], dependencies(root, fake));
    disk.beforeCopy = undefined;
    const directory = join(out, "bunri-pocket-deploy-v1.2.3");
    expect(await readFile(join(directory, "public", "index.html"), "utf8")).toBe("rewritten\n");
    await expect(runBundle(["--check", directory], dependencies(root))).rejects.toThrow("- 中身が違うファイル: public/index.html");
  });

  it("writes nothing when a change between the two builds is put back before the build ends", async () => {
    const root = await repository();
    const asset = join(root, "public", "index.html");
    const committed = readFileSync(asset);
    let calls = 0;
    const fake = {
      stderr: () => {
        calls += 1;
        if (calls === 1) writeFileSync(asset, "rewritten\n");
        if (calls === 3) writeFileSync(asset, committed);
        return "";
      },
    };
    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out], dependencies(root, fake))).rejects.toThrow("一致しません: manifest.json、public/index.html\n");
    expect(calls).toBe(3);
    expect(await readdir(out)).toEqual([]);
  });

  it.each([
    ["--out", "the top of the Git repository", ""],
    ["--out", "a directory in it", "pocket"],
    ["--check", "the top of the Git repository", ""],
    ["--check", "a directory in it", "pocket"],
  ])("leaves every file, directory and the Git index untouched with %s at %s", async (option, _label, place) => {
    const root = await repository(place);
    const top = place === "" ? root : dirname(root);
    const { out } = await build(root);
    // 前から有る作業用のディレクトリ(空)と、中身は同じで更新時刻だけが変わった追跡ファイル。
    mkdirSync(join(root, ".wrangler", "tmp", "old"), { recursive: true });
    writeFileSync(join(root, ".dev.vars"), "PASSWORD_PEPPER=local-secret-value\n");
    utimesSync(join(root, "LICENSE"), 1_600_000_000, 1_600_000_000);
    const before = everything(top);
    expect(before).toMatchObject({ [join(place, ".wrangler/tmp/old")]: "directory" });
    expect(before).toHaveProperty([".git/index"]);

    const cwds: string[] = [];
    const entry = (cwd: string) => { cwds.push(cwd); return "export default {};\n"; };
    const target = option === "--out" ? await temporaryDirectory() : join(out, "bunri-pocket-deploy-v1.2.3");
    await runBundle([option, target], dependencies(root, { entry }));
    expect(everything(top)).toEqual(before);
    // 1 回目も 2 回目も、元の場所ではない別々の場所で作る。
    expect(cwds).toHaveLength(2);
    expect(new Set([...cwds, root]).size).toBe(3);
  });

  it("writes nothing when a tracked asset is rewritten during the first dry-run", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const calls: string[][] = [];
    const fake = {
      stderr: (args: string[]) => {
        if (calls.push(args) === 1) writeFileSync(join(root, "public", "index.html"), "rewritten\n");
        return "";
      },
    };
    const failure = runBundle(["--out", out], dependencies(root, fake));
    await expect(failure).rejects.toThrow("一式を作っている間にリポジトリの状態が変わったため、何も書き出していません");
    await expect(failure).rejects.toThrow("変わったファイル: public/index.html");
    // 2 回目の写しには書き換えた後の中身が入る。2 回の差より先に、ソースが変わったことを知らせる。
    expect(calls).toHaveLength(3);
    expect(await readdir(out)).toEqual([]);
  });

  it.each<[string, (root: string) => void, string]>([
    ["HEAD moves", (root) => { git(root, "commit", "--quiet", "--allow-empty", "--message", "next"); }, "HEAD の commit が、始めに確かめたものと違います"],
    ["a file with uncommitted changes changes again", (root) => { writeFileSync(join(root, "LICENSE"), "changed again\n"); }, "変わったファイル: LICENSE"],
    ["a file with uncommitted changes is deleted", (root) => { rmSync(join(root, "LICENSE")); }, "変わったファイル: LICENSE"],
    ["a file is changed in a way Git does not report", (root) => {
      git(root, "update-index", "--assume-unchanged", "src/index.ts");
      writeFileSync(join(root, "src", "index.ts"), "changed\n");
    }, "commit のバイト列と違います: src/index.ts"],
  ])("writes nothing when %s after the last dry-run", async (_label, change, reason) => {
    const root = await repository();
    await writeFile(join(root, "LICENSE"), "changed\n");
    const out = await temporaryDirectory();
    let calls = 0;
    // 3 回目は作り直しの dry-run。2 回目の写しはもう有る。
    const fake = { stderr: () => { if (++calls === 3) change(root); return ""; } };
    const failure = runBundle(["--out", out], dependencies(root, fake));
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
    const commit = git(root, "rev-parse", "HEAD");
    const { out } = await build(root);
    expect([...(await readBundle(join(out, "bunri-pocket-deploy-v1.2.3"))).keys()]).toContain("public/added.js");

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
    expect(gitEnvironment(environment)).toEqual({ PATH: "value", HOME: "value", GIT_CONFIG_GLOBAL: "value", GIT_OPTIONAL_LOCKS: "0" });
    expect(gitEnvironment({ GIT_OPTIONAL_LOCKS: "1" })).toEqual({ GIT_OPTIONAL_LOCKS: "0" });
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
    expect(await main(["--out", out], root)).toBe(0);
    expect(await main(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], root)).toBe(0);

    const environments = (await readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
    // Worker 本体のビルド、一式の写し、作り直し、--verify の写し。
    expect(environments).toHaveLength(4);
    for (const environment of environments) expect(environment.WRANGLER_WRITE_LOGS).toBe("false");
  });

  it.each<[string, Partial<FakeWrangler>, string]>([
    ["the build location", { entry: (cwd) => `// ${cwd}/src/index.ts\n` }, "絶対パス"],
    ["a third-party package", { entry: () => "// node_modules/example/index.js\n" }, "許可リストに無いパッケージ"],
    ["local secret values", { entry: (cwd) => `// ${readFileSync(join(cwd, ".dev.vars"), "utf8").split("=")[1]}` }, "一致しません: index.js"],
  ])("writes nothing when the Worker contains %s", async (_label, fake, message) => {
    const root = await repository();
    await writeFile(join(root, ".dev.vars"), "PASSWORD_PEPPER=local-secret-value\n");
    const out = await temporaryDirectory();
    await expect(runBundle(["--out", out], dependencies(root, fake))).rejects.toThrow(message);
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
    const messages = [await failure(["--out", out])];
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
    const error = await runBundle(["--out", out], dependencies(root, fake)).then(() => undefined, (reason: Error) => reason);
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
    const codes = [await main(["--out", out], root), await main(["--verify", directory], root)];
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
    const calls: string[][] = [];
    const fake = { stderr: (args: string[]) => { calls.push(args); return ""; } };
    const failure = (args: string[]) => runBundle(args, dependencies(root, fake)).then(() => "", (error: Error) => error.message);

    // manifest の SHA-256 と大きさは実体と合っていて、問題は置いてあるファイルだけ。
    const bundle = withFile("public/.env.local", "TOKEN=local-secret-value\n");
    expect(problems(bundle)).toEqual(["一式に含められないファイルです: public/.env.local"]);
    const out = await temporaryDirectory();
    const messages = [
      await failure(["--out", out]),
      await failure(["--check", await writeFiles(bundle)]),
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

  it("copies no local secret files, and gives each build different made-up values", async () => {
    const root = await repository();
    const secretFiles = [
      ".env", ".env.local", ".env.production.local", ".dev.vars", ".dev.vars.staging", "src/.env",
      ".dev.vars.example", ".env.example", ".env.local.example",
    ];
    for (const path of secretFiles) await writeFile(join(root, path), "PASSWORD_PEPPER=local-secret-value\n");
    git(root, "add", "--force", ".env", ".dev.vars.staging");
    const copies: { files: string[]; devVars: string }[] = [];
    const entry = (cwd: string) => {
      const files = [...readdirSync(cwd), ...readdirSync(join(cwd, "src")).map((name) => `src/${name}`)];
      copies.push({
        files: files.filter((path) => /\.(env|dev\.vars)/.test(path)).sort(),
        devVars: readFileSync(join(cwd, ".dev.vars"), "utf8"),
      });
      return "export default {};\n";
    };
    await runBundle(["--out", await temporaryDirectory()], dependencies(root, { entry }));
    expect(copies).toEqual(["first-build", "second-build"].map((value) => ({
      files: [".dev.vars"],
      devVars: `SETUP_TOKEN_HASH=${value}\nPASSWORD_PEPPER=${value}\nSESSION_HMAC_KEY=${value}\n`,
    })));
  });

  it("names a file that cannot be put into the bundle by its path in the repository", async () => {
    const root = await repository();
    await rm(join(root, "LICENSE"));
    await expect(build(root)).rejects.toThrow(/^通常のファイルがありません: LICENSE$/);
    await symlink("package.json", join(root, "LICENSE"));
    await expect(build(root)).rejects.toThrow(/^通常のファイルがありません: LICENSE$/);
  });

  it("writes nothing when the dry-run of the finished bundle warns", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const fake = { stderr: (args: string[]) => (args.includes("--name") ? "[WARNING] Something\n" : "") };
    await expect(runBundle(["--out", out], dependencies(root, fake))).rejects.toThrow("一式の写しでの dry-run");
    expect(await readdir(out)).toEqual([]);
  });

  it("removes what it wrote when writing a file of the bundle fails, and can be run again", async () => {
    const root = await repository();
    const existing = await temporaryDirectory();
    await writeFile(join(existing, "keep.txt"), "keep");
    const created = join(await temporaryDirectory(), "nested", "out");
    for (const [out, kept] of [[existing, ["keep.txt"]], [created, []]] as const) {
      const run = () => runBundle(["--out", out], dependencies(root));
      disk.fullAt = "bunri-pocket-deploy-v1.2.3/public/index.html";
      await expect(run()).rejects.toThrow("ENOSPC: no space left on device");
      expect(await readdir(out)).toEqual(kept);

      disk.fullAt = undefined;
      await run();
      await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
      expect((await readdir(out)).sort()).toEqual(["bunri-pocket-deploy-v1.2.3", ...kept]);
    }
  });

  it("leaves nothing under the final name when moving the bundle into place fails, and can be run again", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const run = () => runBundle(["--out", out], dependencies(root));
    disk.failRenameTo = join(out, "bunri-pocket-deploy-v1.2.3");
    await expect(run()).rejects.toThrow("EIO: i/o error, rename");
    expect(await readdir(out)).toEqual([]);

    disk.failRenameTo = undefined;
    await run();
    await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
    expect(await readdir(out)).toEqual(["bunri-pocket-deploy-v1.2.3"]);
  });

  it("writes everything under a temporary name first, so an interrupted run leaves nothing under the final name and can be run again", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    // 書き出しの途中で中断された実行が残すもの。
    const leftover = ".bunri-pocket-deploy-v1.2.3.tmp-abc123";
    await mkdir(join(out, leftover, "bunri-pocket-deploy-v1.2.3"), { recursive: true });
    await writeFile(join(out, leftover, "bunri-pocket-deploy-v1.2.3", "index.js"), "partial");

    // 出力先への書き込みのたびに、その時点で出力先に有る名前を控える。
    const seen: string[][] = [];
    disk.beforeWrite = (path) => { if (path.startsWith(`${out}/`)) seen.push(readdirSync(out)); };
    await runBundle(["--out", out], dependencies(root));
    disk.beforeWrite = undefined;

    // 一式の 5 つのファイルを書く間、出力先に有るのは一時名のものだけ。
    expect(seen).toHaveLength(5);
    for (const names of seen) {
      expect(names).toHaveLength(2);
      for (const name of names) expect(name).toMatch(/^\.bunri-pocket-deploy-v1\.2\.3\.tmp-/);
    }
    expect((await readdir(out)).sort()).toEqual([leftover, "bunri-pocket-deploy-v1.2.3"]);
    expect(await readFile(join(out, leftover, "bunri-pocket-deploy-v1.2.3", "index.js"), "utf8")).toBe("partial");
    await runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root));
  });

  it("keeps the final name when something else creates it during the build", async () => {
    const root = await repository();
    const out = await temporaryDirectory();
    const name = "bunri-pocket-deploy-v1.2.3";
    const other = join(out, name, "other.txt");
    const fake = {
      stderr: () => {
        mkdirSync(dirname(other), { recursive: true });
        writeFileSync(other, "other");
        return "";
      },
    };
    await expect(runBundle(["--out", out], dependencies(root, fake))).rejects.toThrow(`既にあるため、上書きしません: ${join(out, name)}`);
    expect(await readdir(out)).toEqual([name]);
    expect(await readFile(other, "utf8")).toBe("other");
  });

  it("never overwrites an existing bundle", async () => {
    const root = await repository();
    const { out } = await build(root);
    await expect(runBundle(["--out", out], dependencies(root))).rejects.toThrow("上書きしません");
  });

  it("requires the installed wrangler to match package.json and the verified bundle", async () => {
    const root = await repository();
    const { out } = await build(root);
    await writeFile(join(root, "node_modules", "wrangler", "package.json"), JSON.stringify({ version: "4.128.0", engines: { node: ">=22.19.0" } }));
    await expect(build(root)).rejects.toThrow("package.json の指定");
    await expect(runBundle(["--verify", join(out, "bunri-pocket-deploy-v1.2.3")], dependencies(root))).rejects.toThrow("wrangler 4.177.0 用");
  });

  it("requires node.minimum to match the installed wrangler when verifying", async () => {
    const root = await repository();
    const directory = join((await build(root)).out, "bunri-pocket-deploy-v1.2.3");
    const path = join(directory, "manifest.json");
    await writeFile(path, (await readFile(path, "utf8")).replace("22.19.0", "20.0.0"));
    await expect(runBundle(["--verify", directory], dependencies(root))).rejects.toThrow("node.minimum は 20.0.0 ですが、wrangler 4.177.0 が求める下限は 22.19.0 です");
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

  describe("--check", () => {
    /** 一式を作り、change で変えてから比べる。結果の文言を返し、作業用の場所の外に何も書いていないことを確かめる。 */
    async function checkBundle(change: (directory: string) => Promise<unknown> = async () => undefined): Promise<{ code: number; message: string }> {
      const root = await repository();
      const directory = join((await build(root)).out, "bunri-pocket-deploy-v1.2.3");
      await change(directory);
      const place = dirname(directory);
      const before = [everything(place), everything(root)];
      const written: string[] = [];
      disk.beforeWrite = (path) => { written.push(path); };
      const output: string[] = [];
      const result = await runBundle(["--check", directory], dependencies(root, {}, output))
        .then(() => ({ code: 0, message: output.join("\n") }), (error: Error) => ({ code: 1, message: error.message }));
      disk.beforeWrite = undefined;
      expect([everything(place), everything(root)]).toEqual(before);
      const workspace = join(await realpath(tmpdir()), "bunri-pocket-bundle-");
      expect(written.filter((path) => !path.startsWith(workspace))).toEqual([]);
      return result;
    }

    it("accepts the bundle built from the same source", async () => {
      const { code, message } = await checkBundle();
      expect(code).toBe(0);
      expect(message).toContain("入っている一式は、今のソースから作ったものと同じです");
      expect(message).toMatch(/manifest\.json の SHA-256: [0-9a-f]{64}/);
    });

    it.each<[string, (directory: string) => Promise<unknown>, string[]]>([
      ["a changed file", (directory) => writeFile(join(directory, "public", "index.html"), "<!doctype htmL>\n"), ["- 中身が違うファイル: public/index.html"]],
      ["an extra file", (directory) => writeFile(join(directory, "public", "extra.js"), ""), ["- 余分なファイル: public/extra.js"]],
      ["a missing file", (directory) => rm(join(directory, "LICENSE")), ["- 足りないファイル: LICENSE"]],
      ["several differences", async (directory) => {
        await writeFile(join(directory, "manifest.json"), "{}\n");
        await rename(join(directory, "index.js"), join(directory, "main.js"));
      }, ["- 足りないファイル: index.js", "- 余分なファイル: main.js", "- 中身が違うファイル: manifest.json"]],
      ["a directory left empty", (directory) => rm(join(directory, "public", "index.html")), ["- 足りないファイル: public/index.html", "- 空のディレクトリ: public"]],
      ["an extra empty directory, with every file the same", (directory) => mkdir(join(directory, "public", "empty")), ["- 空のディレクトリ: public/empty"]],
      ["an empty bundle directory", async (directory) => { await rm(directory, { recursive: true }); await mkdir(directory); }, [
        "- 足りないファイル: LICENSE", "- 足りないファイル: index.js", "- 足りないファイル: manifest.json",
        "- 足りないファイル: public/index.html", "- 足りないファイル: wrangler.jsonc", "- 空のディレクトリ: .",
      ]],
    ])("names %s and tells how to rebuild", async (_label, change, lines) => {
      const { code, message } = await checkBundle(change);
      expect(code).toBe(1);
      expect(message.split("\n").filter((line) => line.startsWith("- "))).toEqual(lines);
      expect(message).toContain("make pocket-bundle を実行して commit します");
    });

    it.each<[string, (directory: string) => Promise<unknown>]>([
      ["is missing", (directory) => rm(directory, { recursive: true })],
      ["is a file", async (directory) => { await rm(directory, { recursive: true }); await writeFile(directory, ""); }],
    ])("fails when the bundle directory %s", async (_label, change) => {
      const { code, message } = await checkBundle(change);
      expect(code).toBe(1);
      expect(message).toContain("一式のディレクトリがありません");
      expect(message).toContain("make pocket-bundle を実行して commit します");
    });

    it("finds a source change that is not in the bundle, and stops with exit code 1", async () => {
      const root = await repository();
      const { out } = await build(root);
      await writeFile(join(root, "public", "index.html"), "changed\n");
      const directory = join(out, "bunri-pocket-deploy-v1.2.3");
      await expect(runBundle(["--check", directory], dependencies(root))).rejects.toThrow("- 中身が違うファイル: public/index.html");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      expect(await main(["--check", join(out, "missing")], root)).toBe(1);
    });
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
      // 本物も、--outdir の有無によらず、config のあるディレクトリに作業用のディレクトリを作る。
      mkdirSync(join(cwd, ".wrangler", "tmp", "deploy"), { recursive: true });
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

async function build(root: string): Promise<{ out: string; output: string[] }> {
  const out = join(await temporaryDirectory(), "out");
  const output: string[] = [];
  await runBundle(["--out", out], dependencies(root, {}, output));
  return { out, output };
}

/** 確認用のリポジトリを作り、package.json のあるディレクトリを返す。place を渡すと、リポジトリの最上位の下のその名前の場所に置く。 */
async function repository(place = ""): Promise<string> {
  const top = join(await temporaryDirectory(), "repository");
  const root = join(top, place);
  const files: Record<string, string> = {
    ".gitignore": "node_modules/\n.dev.vars\n",
    "LICENSE": "MIT License\n",
    "package.json": JSON.stringify({ version: "1.2.3", devDependencies: { wrangler: "4.177.0" } }),
    "public/index.html": "<!doctype html>\n",
    "src/index.ts": "export default {};\n",
    "wrangler.jsonc": repositoryConfigText,
    "node_modules/wrangler/package.json": JSON.stringify({ version: "4.177.0", engines: { node: ">=22.19.0" } }),
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  git(top, "init", "--quiet");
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

/** ディレクトリの中の全部のもの(空のディレクトリ、.git、node_modules も含む)の、種類、実行権限の有無、中身。 */
function everything(directory: string, prefix = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(join(directory, prefix))) {
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const stats = lstatSync(join(directory, path));
    if (stats.isDirectory()) Object.assign(found, { [path]: "directory" }, everything(directory, path));
    else if (stats.isSymbolicLink()) found[path] = `symlink ${readlinkSync(join(directory, path))}`;
    else found[path] = `file ${(stats.mode & 0o100) === 0 ? "-" : "x"} ${sha256(readFileSync(join(directory, path)))}`;
  }
  return found;
}

/** ソースを置いた場所の全ファイル。Git が数えないディレクトリと、node_modules、.git を除く。 */
function sourceFiles(directory: string): Record<string, string> {
  return Object.fromEntries(Object.entries(everything(directory))
    .filter(([path, content]) => content !== "directory" && !["node_modules", ".git"].includes(path.split("/")[0]!)));
}

function hashes(files: BundleFiles): Record<string, string> {
  return Object.fromEntries([...files].map(([path, content]): [string, string] => [path, sha256(content)]).sort());
}
