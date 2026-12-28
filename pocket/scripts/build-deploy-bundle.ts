import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  bundleName,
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
  type BundleSource,
  type BundledPackage,
  type CommandResult,
  type ForbiddenText,
} from "./lib/deploy-bundle";

const USAGE = `使い方:
  npm run bundle:deploy -- --out <ディレクトリ> [--no-tag-check]
  npm run bundle:deploy -- --verify <一式のディレクトリ>`;
const WRANGLER_TIMEOUT_MS = 120_000;
const DRY_RUN_HINT =
  "wrangler の出力は、設定の値を含むことがあるため表示しません。" +
  "原因を調べるときは、npx wrangler deploy --dry-run を手で実行します(一式を調べるときは、一式の写しの中で実行します)";
const CHANGED_DURING_BUILD =
  "一式を作っている間にリポジトリの状態が変わったため、何も書き出していません。変更が終わってから、もう一度実行します";
/** Git の対象を cwd のリポジトリ以外に向けたり、その読み方を変えたりする環境変数(git rev-parse --local-env-vars の一覧)。 */
const GIT_REPOSITORY_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];
/** commit に記録されたオブジェクトそのものを読むための指定。refs/replace による差し替えを通さない。 */
const STORED_OBJECTS = "--no-replace-objects";
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export type BundleOptions =
  | { mode: "build"; out: string; tagCheck: boolean }
  | { mode: "verify"; directory: string };

export interface BundleDependencies {
  /** リポジトリの最上位。 */
  root: string;
  home: string;
  output(message: string): void;
  wrangler(args: string[], options: { cwd: string; home: string }): CommandResult;
}

/** 一式の出どころと、作っている間に変わっていないことを確かめるための控え。 */
interface SourceState {
  source: BundleSource;
  /** 未 commit の変更があるファイルと、その中身を表す値。タグの検査では、変更があれば失敗するため常に空。 */
  uncommitted: Map<string, string>;
}

/** commit の tree の 1 行。mode は 100644(通常)、100755(実行できる)、120000(symlink)など。 */
interface CommittedEntry {
  mode: string;
  object: string;
  path: string;
}

interface BuildInput {
  version: string;
  source: BundleSource;
  wranglerVersion: string;
  nodeMinimum: string;
  publicPaths: string[];
}

export function parseBundleArgs(args: string[]): BundleOptions {
  if (args.length === 2 && args[0] === "--verify" && isValue(args[1])) return { mode: "verify", directory: args[1] };
  const tagCheck = !args.includes("--no-tag-check");
  const rest = args.filter((argument) => argument !== "--no-tag-check");
  if (rest.length === 2 && rest[0] === "--out" && isValue(rest[1]) && args.length - rest.length <= 1) {
    return { mode: "build", out: rest[1], tagCheck };
  }
  throw new Error(USAGE);
}

function isValue(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !value.startsWith("--");
}

export async function runBundle(args: string[], dependencies: BundleDependencies): Promise<void> {
  const options = parseBundleArgs(args);
  const workspace = await mkdtemp(join(await realpath(tmpdir()), "bunri-pocket-bundle-"));
  try {
    if (options.mode === "verify") await verify(resolve(options.directory), workspace, dependencies);
    else await build(resolve(options.out), options.tagCheck, workspace, dependencies);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function verify(directory: string, workspace: string, dependencies: BundleDependencies): Promise<void> {
  const files = await readBundle(directory);
  await selfCheck(files, workspace, dependencies);
  const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json"))) as { wrangler: { version: string }; node: { minimum: string } };
  const { version, engines } = await readWranglerPackage(dependencies.root);
  if (manifest.wrangler.version !== version) {
    throw new Error(`一式は wrangler ${manifest.wrangler.version} 用ですが、確かめた wrangler は ${version} です`);
  }
  const nodeMinimum = minimumNodeVersion(engines.node);
  if (manifest.node.minimum !== nodeMinimum) {
    throw new Error(`manifest.json の node.minimum は ${manifest.node.minimum} ですが、wrangler ${version} が求める下限は ${nodeMinimum} です`);
  }
  report(files, dependencies);
  dependencies.output("一式の検査に合格しました");
}

async function build(out: string, tagCheck: boolean, workspace: string, dependencies: BundleDependencies): Promise<void> {
  const { root, output } = dependencies;
  const packageJson = await readJson(join(root, "package.json")) as { version: string; devDependencies: { wrangler: string } };
  const { version } = packageJson;
  const sourceState = readSourceState(root, version, tagCheck);
  const name = bundleName(version);
  const directory = join(out, name);
  const archive = `${directory}.tar.gz`;
  await assertAbsent([directory, archive]);

  const wranglerPackage = await readWranglerPackage(root);
  if (wranglerPackage.version !== packageJson.devDependencies.wrangler) {
    throw new Error(`導入済みの wrangler(${wranglerPackage.version})が package.json の指定(${packageJson.devDependencies.wrangler})と違います`);
  }
  const input: BuildInput = {
    version,
    source: sourceState.source,
    wranglerVersion: wranglerPackage.version,
    nodeMinimum: minimumNodeVersion(wranglerPackage.engines.node),
    publicPaths: listFiles(root, ["--cached", "--", "public"]),
  };
  // 一式に入れられないファイルを追跡しているなら、wrangler を起動する前に止める。
  assertPassed("一式に入れるファイルの検査", pathProblems(input.publicPaths));

  const files = await assemble(root, join(workspace, "first"), input, dependencies);
  await selfCheck(files, workspace, dependencies);
  await checkReproducible(files, workspace, input, dependencies);

  // 固められない一式を書き出し始めないよう、出力先に触れる前に組み立てる。
  const archiveBytes = createTarGz(name, files);
  assertSourceUnchanged(root, version, tagCheck, sourceState);
  await writeOutputs(out, name, files, archiveBytes);
  output(`一式: ${directory}`);
  output(`固めたもの: ${archive}`);
  report(files, dependencies);
}

/**
 * 一式と固めたものを、出力先の中の一時名のディレクトリに書き切ってから、最終名へ移す。
 * 途中で失敗しても中断されても、最終名には書きかけのものが現れない。失敗したときは、一時名のディレクトリを消す。
 */
async function writeOutputs(out: string, name: string, files: BundleFiles, archiveBytes: Uint8Array): Promise<void> {
  const directory = join(out, name);
  const archive = `${directory}.tar.gz`;
  await mkdir(out, { recursive: true });
  const staging = await mkdtemp(join(out, `.${name}.tmp-`));
  try {
    const stagedDirectory = join(staging, name);
    const stagedArchive = `${stagedDirectory}.tar.gz`;
    await writeBundle(stagedDirectory, files);
    await writeFile(stagedArchive, archiveBytes, { flag: "wx" });
    // rename は既にあるファイルを置き換えるため、作っている間にほかが作ったものが無いことを、移す直前にも確かめる。
    await assertAbsent([directory, archive]);
    await rename(stagedDirectory, directory);
    try {
      await rename(stagedArchive, archive);
    } catch (error) {
      // 片方だけを最終名に残さない。
      await rename(directory, stagedDirectory).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function assertAbsent(paths: string[]): Promise<void> {
  for (const path of paths) {
    if (await exists(path)) throw new Error(`既にあるため、上書きしません: ${path}`);
  }
}

/**
 * 一式の出どころを決める。タグの検査では、版と同じタグが HEAD を指し、作業ツリーが HEAD とバイト単位で同じであることを求める。
 * 検査を外しても、Git が変更なしとみなすファイルのバイト列は確かめる。意図しない変換が、commit の内容として一式に入るため。
 */
export function readSource(root: string, version: string, tagCheck: boolean): BundleSource {
  return readSourceState(root, version, tagCheck).source;
}

function readSourceState(root: string, version: string, tagCheck: boolean): SourceState {
  const commit = git(root, ["rev-parse", "HEAD"]).trim();
  if (!tagCheck) {
    // 名前の変更をまとめると元の名前が出ないため、--no-renames で両方を出す。
    const changed = git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]).split("\0").filter((path) => path !== "");
    assertCommittedBytes(root, new Set(changed));
    return {
      source: { tag: null, commit },
      uncommitted: new Map(changed.map((path): [string, string] => [path, workingTreeMark(join(root, path))])),
    };
  }
  const tag = `v${version}`;
  const tagged = runGit(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  if (tagged.code !== 0) throw new Error(`タグ ${tag} がありません(検証用なら --no-tag-check を付けます)`);
  if (tagged.stdout.trim() !== commit) throw new Error(`タグ ${tag} が HEAD を指していません(検証用なら --no-tag-check を付けます)`);
  if (git(root, ["status", "--porcelain", "--untracked-files=all"]) !== "") {
    throw new Error("作業ツリーに commit していない変更があります(検証用なら --no-tag-check を付けます)");
  }
  assertCommittedBytes(root);
  return { source: { tag, commit }, uncommitted: new Map() };
}

/**
 * 書き出しの直前に、始めと同じ検査をもう一度行う。作っている間に HEAD、タグ、追跡しているファイルが変わると、
 * 始めに確かめた出どころと違う内容の一式になるため、何も書き出さずに止める。
 */
function assertSourceUnchanged(root: string, version: string, tagCheck: boolean, before: SourceState): void {
  let after: SourceState;
  try {
    after = readSourceState(root, version, tagCheck);
  } catch (error) {
    throw new Error(`${CHANGED_DURING_BUILD}\n${error instanceof Error ? error.message : "始めと同じ検査に通りません"}`);
  }
  if (after.source.tag !== before.source.tag || after.source.commit !== before.source.commit) {
    throw new Error(`${CHANGED_DURING_BUILD}\nHEAD の commit が、始めに確かめたものと違います`);
  }
  const changed = [...new Set([...before.uncommitted.keys(), ...after.uncommitted.keys()])]
    .filter((path) => before.uncommitted.get(path) !== after.uncommitted.get(path))
    .sort();
  if (changed.length > 0) throw new Error(`${CHANGED_DURING_BUILD}\n変わったファイル: ${shownPaths(changed)}`);
}

/** 作業ツリーのファイルの中身を表す値。無いもの、symlink、それ以外のものも区別する。 */
function workingTreeMark(path: string): string {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    const { code } = error as { code?: string };
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
  if (stats.isSymbolicLink()) return `symlink ${readlinkSync(path)}`;
  if (stats.isFile()) return `file ${sha256(readFileSync(path))}`;
  return "other";
}

function shownPaths(paths: string[]): string {
  return paths.slice(0, 5).join("、") + (paths.length > 5 ? ` ほか ${paths.length - 5} 件` : "");
}

/** changed(未 commit の変更があるファイル)を除き、作業ツリーのファイルが commit とバイト単位で同じことを確かめる。 */
function assertCommittedBytes(root: string, changed: ReadonlySet<string> = new Set()): void {
  const converted = pathsDifferentFromIndex(root, changed);
  if (converted.length === 0) return;
  throw new Error(
    `作業ツリーのファイルの中身が、commit のバイト列と違います: ${shownPaths(converted)}\n` +
    "Git の改行の自動変換(core.autocrlf や .gitattributes)が原因のことがあります。変換しない設定で clone し直します",
  );
}

/** git status は改行の変換などを差と見なさないため、変換を通さないハッシュで比べる。changed 以外の index が HEAD と同じであることを前提にする。 */
function pathsDifferentFromIndex(root: string, changed: ReadonlySet<string>): string[] {
  const entries = listFiles(root, ["--stage"]).map((entry) => {
    // 「mode blob stage<TAB>path」の形。
    const tab = entry.indexOf("\t");
    const [mode, blob] = entry.slice(0, tab).split(" ");
    return { mode, blob, path: entry.slice(tab + 1) };
  }).filter(({ mode, path }) => mode !== "120000" && !changed.has(path));
  const hashes = git(root, ["hash-object", "--no-filters", "--stdin-paths"], entries.map(({ path }) => `${path}\n`).join("")).split("\n");
  return entries.filter(({ blob }, index) => hashes[index] !== blob).map(({ path }) => path);
}

/** sourceRoot の内容から一式を組み立てる。ファイルには書かず、中身だけを返す。 */
async function assemble(
  sourceRoot: string,
  workspace: string,
  input: BuildInput,
  dependencies: BundleDependencies,
): Promise<BundleFiles> {
  const outdir = join(workspace, "worker");
  const config = join(sourceRoot, "wrangler.jsonc");
  // wrangler は binding の表に vars などの値を表示する。設置用 config を作れない設定なら、起動する前に止める。
  const deployConfig = createDeployConfig(await readJson(config));
  await dryRun("Worker 本体のビルド", ["--config", config, "--outdir", outdir], { cwd: sourceRoot, home: join(workspace, "home") }, dependencies);

  const files: BundleFiles = new Map();
  files.set("index.js", await readFile(join(outdir, "index.js")));
  files.set("LICENSE", await readRegularFile(join(sourceRoot, "LICENSE")));
  files.set("wrangler.jsonc", new TextEncoder().encode(serializeJson(deployConfig)));
  for (const path of input.publicPaths) files.set(path, await readRegularFile(join(sourceRoot, path)));

  const { packages, unknown } = matchBundledPackages(files.get("index.js")!);
  if (unknown.length > 0) throw new Error(`index.js に許可リストに無いパッケージが含まれています: ${unknown.join("、")}`);
  await checkInstalledPackages(sourceRoot, packages);
  files.set("manifest.json", new TextEncoder().encode(createManifest({ ...input, bundledPackages: packages, files })));
  return files;
}

async function checkInstalledPackages(root: string, packages: BundledPackage[]): Promise<void> {
  for (const { name, version, license } of packages) {
    const installed = await readJson(join(root, "node_modules", name, "package.json"));
    if (installed.version !== version || installed.license !== license) {
      throw new Error(`許可リストの版かライセンスが、導入済みのものと違います: ${name}`);
    }
  }
}

/** 中身の検査と、ログインしていない状態での dry-run。dry-run は写しで行い、一式には何も書かせない。 */
async function selfCheck(files: BundleFiles, workspace: string, dependencies: BundleDependencies): Promise<void> {
  assertPassed("一式の検査", bundleProblems(files, { forbiddenTexts: await localPaths(workspace, dependencies) }));
  const copy = join(workspace, "copy");
  await writeBundle(copy, files);
  const config = join(copy, "wrangler.jsonc");
  const { name } = await readJson(config);
  await dryRun("一式の写しでの dry-run", ["--config", config, "--name", String(name)], { cwd: copy, home: join(workspace, "copy-home") }, dependencies);
}

/** 新しいホームで dry-run を行う。空の --env-file を渡し、wrangler が既定で読む cwd の .env と .env.local を読ませない。 */
async function dryRun(
  label: string,
  args: string[],
  options: { cwd: string; home: string },
  dependencies: BundleDependencies,
): Promise<void> {
  await mkdir(options.home, { recursive: true });
  const envFile = join(options.home, "empty.env");
  await writeFile(envFile, "", { flag: "wx" });
  assertPassed(label, dryRunProblems(dependencies.wrangler(["deploy", "--dry-run", "--env-file", envFile, ...args], options)), DRY_RUN_HINT);
}

/**
 * 別の場所に置いたソースから作り直し、manifest がバイト単位で一致することを確かめる。
 * タグの検査ありでは、始めに確かめた commit の中身をソースにする。作っている間に作業ツリーが変わっていれば、
 * 書き出しの前に元へ戻されていても、作業ツリーから作ったものと一致しない。
 * 検査を外したときは、未 commit の変更を含めて作るため、作業ツリーの写しをソースにする。
 */
async function checkReproducible(
  files: BundleFiles,
  workspace: string,
  input: BuildInput,
  dependencies: BundleDependencies,
): Promise<void> {
  const { root } = dependencies;
  const { tag, commit } = input.source;
  const elsewhere = join(workspace, "elsewhere", "source");
  let { publicPaths } = input;
  if (tag === null) {
    await copyWorkingTree(root, elsewhere);
  } else {
    const entries = committedEntries(root, commit);
    await writeCommittedFiles(root, entries, elsewhere);
    // git ls-files -- public と同じ範囲を、commit の一覧から取る。
    publicPaths = entries.map(({ path }) => path).filter((path) => path === "public" || path.startsWith("public/"));
  }
  await symlink(join(root, "node_modules"), join(elsewhere, "node_modules"));
  // 元の場所の .dev.vars とは違う値を置く。ローカルの秘密の値が一式に混ざるなら、ここで差が出る。
  await writeFile(
    join(elsewhere, ".dev.vars"),
    ["SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"].map((key) => `${key}=reproducibility-check\n`).join(""),
    { flag: "wx" },
  );
  const rebuilt = await assemble(elsewhere, join(workspace, "second"), { ...input, publicPaths }, dependencies);
  if (sha256(rebuilt.get("manifest.json")!) === sha256(files.get("manifest.json")!)) return;
  const different = [...new Set([...files.keys(), ...rebuilt.keys()])].filter((path) => {
    const left = files.get(path);
    const right = rebuilt.get(path);
    return left === undefined || right === undefined || sha256(left) !== sha256(right);
  });
  const hint = tag === null
    ? ""
    : "\n作り直しには commit の中身を使っています。作っている間に作業ツリーのファイルを変えたときは、変更が終わってから、もう一度実行します";
  throw new Error(`別の場所で作り直すと、一式が一致しません: ${different.join("、")}${hint}`);
}

/** 作り直しのソースとして置くファイルか。node_modules は導入済みのものを使い、手元の秘密の値を置くファイルは写さない。 */
function isRebuildSource(path: string): boolean {
  // symlink の node_modules は .gitignore の「node_modules/」に当たらず、一覧に出てくる。
  return path !== "node_modules" && !isLocalSecretFile(path);
}

/** 作業ツリーのファイル(追跡しているものと、無視していない未追跡のもの)を directory に写す。 */
async function copyWorkingTree(root: string, directory: string): Promise<void> {
  for (const path of listFiles(root, ["--cached", "--others", "--exclude-standard"])) {
    if (!isRebuildSource(path) || !await exists(join(root, path))) continue;
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await cp(join(root, path), join(directory, path), { verbatimSymlinks: true });
  }
}

/** commit の tree にあるファイルの一覧。作業ツリーと index は読まない。 */
function committedEntries(root: string, commit: string): CommittedEntry[] {
  return git(root, [STORED_OBJECTS, "ls-tree", "-r", "-z", commit]).split("\0").filter((entry) => entry !== "").map((entry) => {
    // 「mode type object<TAB>path」の形。
    const tab = entry.indexOf("\t");
    const [mode, , object] = entry.slice(0, tab).split(" ");
    return { mode: mode ?? "", object: object ?? "", path: entry.slice(tab + 1) };
  });
}

/**
 * commit のファイルを、blob の中身のまま directory に置く。作業ツリーを読まず、属性や改行の変換も通さない。
 * symlink と実行権限は、Git が取り出したときと同じにする。
 */
async function writeCommittedFiles(root: string, entries: CommittedEntry[], directory: string): Promise<void> {
  for (const { mode, object, path } of entries) {
    if (!isRebuildSource(path)) continue;
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    if (mode === "120000") await symlink(readBlob(root, object), target);
    else if (mode === "100644") await writeFile(target, readBlob(root, object), { flag: "wx", mode: 0o666 });
    else if (mode === "100755") await writeFile(target, readBlob(root, object), { flag: "wx", mode: 0o777 });
    else throw new Error(`通常のファイルと symlink 以外は、作り直しのソースにできません: ${path}`);
  }
}

function readBlob(root: string, object: string): Buffer {
  const result = spawnSync("git", [STORED_OBJECTS, "cat-file", "blob", object], {
    cwd: root,
    env: gitEnvironment(),
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`git cat-file に失敗しました: ${result.error?.message ?? result.stderr.toString().trim()}`);
  }
  return result.stdout;
}

async function localPaths(workspace: string, { root, home }: BundleDependencies): Promise<ForbiddenText[]> {
  const paths: ForbiddenText[] = [
    { label: "ビルドした場所の絶対パス", text: root },
    { label: "ビルドした場所の絶対パス", text: await realpath(root) },
    { label: "作業用の場所の絶対パス", text: workspace },
    { label: "ホームのパス", text: home },
    { label: "ホームのパス", text: await realpath(home) },
  ];
  // ホームが "/" の環境では、どのファイルにも一致してしまうため除く。
  return paths.filter(({ text }, index) => text.length > 1 && paths.findIndex((path) => path.text === text) === index);
}

/** ディレクトリの全ファイルを読む。通常のファイルとディレクトリ以外、空のディレクトリは受け付けない。 */
export async function readBundle(directory: string): Promise<BundleFiles> {
  const files: BundleFiles = new Map();
  const visit = async (prefix: string): Promise<void> => {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true });
    if (entries.length === 0) throw new Error(`一式に空のディレクトリがあります: ${prefix || "."}`);
    for (const entry of entries) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.set(path, await readFile(join(directory, path)));
      else throw new Error(`一式に通常のファイルではないものがあります: ${path}`);
    }
  };
  await visit("");
  return files;
}

async function writeBundle(directory: string, files: BundleFiles): Promise<void> {
  for (const [path, bytes] of files) {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
  }
}

function report(files: BundleFiles, { output }: BundleDependencies): void {
  output(`ファイル数: ${files.size}`);
  output(`manifest.json の SHA-256: ${sha256(files.get("manifest.json")!)}`);
}

function assertPassed(label: string, problems: string[], hint?: string): void {
  if (problems.length === 0) return;
  const lines = [`${label}に失敗しました:`, ...problems.map((problem) => `- ${problem}`), ...(hint === undefined ? [] : [hint])];
  throw new Error(lines.join("\n"));
}

async function readWranglerPackage(root: string): Promise<{ version: string; engines: { node: string } }> {
  return await readJson(join(root, "node_modules", "wrangler", "package.json")) as { version: string; engines: { node: string } };
}

/** JSON.parse の例外は入力の断片を含むため、伝えずにパスだけを示す。 */
async function readJson(path: string): Promise<Record<string, unknown>> {
  const content = await readFile(path, "utf8");
  try {
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    throw new Error(`厳密な JSON として読めません: ${path}`);
  }
}

async function readRegularFile(path: string): Promise<Uint8Array> {
  if (!(await lstat(path)).isFile()) throw new Error(`通常のファイルではありません: ${path}`);
  return readFile(path);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

function listFiles(root: string, args: string[]): string[] {
  return git(root, ["ls-files", "-z", ...args]).split("\0").filter((path) => path !== "");
}

function git(root: string, args: string[], input?: string): string {
  const result = runGit(root, args, input);
  if (result.code !== 0) throw new Error(`git ${args.find((argument) => !argument.startsWith("-"))} に失敗しました: ${result.stderr.trim()}`);
  return result.stdout;
}

function runGit(root: string, args: string[], input?: string): CommandResult {
  return run("git", args, { cwd: root, env: gitEnvironment(), input });
}

/**
 * Git に渡す環境変数。親の環境変数から、対象を cwd のリポジトリ以外に向けるものを除く。
 * 残すと、root ではないリポジトリを読み、その index を書き換えることがある(Git のフックの中から実行したときなど)。
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = { ...env };
  for (const name of GIT_REPOSITORY_ENV) delete kept[name];
  return kept;
}

function run(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number; input?: string },
): CommandResult {
  const result = spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (result.error !== undefined) return { code: 1, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error.message}` };
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

/**
 * 親の環境変数と利用者のログインを引き継がずに wrangler を呼ぶ。
 * wrangler の出力は設定の値を含むことがあるため、成功しても失敗しても表示せず、検査のためだけに返す。
 * 同じ理由で、wrangler が既定でホームに書くログのファイルも書かせない。
 */
function wranglerRunner(root: string): BundleDependencies["wrangler"] {
  return (args, { cwd, home }) => run(process.execPath, [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      NO_COLOR: "1",
      WRANGLER_HIDE_BANNER: "true",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_WRITE_LOGS: "false",
    },
    timeout: WRANGLER_TIMEOUT_MS,
  });
}

/** コマンドとしての入口。root に導入済みの wrangler を使い、終了コードを返す。 */
export async function main(args: string[], root: string): Promise<number> {
  try {
    await runBundle(args, { root, home: homedir(), output: (message) => console.log(message), wrangler: wranglerRunner(root) });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "一式の作成に失敗しました");
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), resolve(dirname(fileURLToPath(import.meta.url)), "..")).then((code) => { process.exitCode = code; });
}
