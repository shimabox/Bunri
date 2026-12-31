import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, readFileSync, readlinkSync, statSync, utimesSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  bundleName,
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
  type CommandResult,
  type ForbiddenText,
} from "./lib/deploy-bundle";

const USAGE = `使い方:
  npm run bundle:deploy -- --out <ディレクトリ>
  npm run bundle:deploy -- --check <一式のディレクトリ>
  npm run bundle:deploy -- --verify <一式のディレクトリ>`;
const WRANGLER_TIMEOUT_MS = 120_000;
const DRY_RUN_HINT =
  "wrangler の出力は、設定の値を含むことがあるため表示しません。" +
  "原因を調べるときは、npx wrangler deploy --dry-run を手で実行します(一式を調べるときは、一式の写しの中で実行します)";
const CHANGED_DURING_BUILD =
  "一式を作っている間にリポジトリの状態が変わったため、何も書き出していません。変更が終わってから、もう一度実行します";
const REBUILD_HINT = "リポジトリの根で make pocket-bundle を実行して commit します";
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
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export type BundleOptions =
  | { mode: "build"; out: string }
  | { mode: "check"; directory: string }
  | { mode: "verify"; directory: string };

export interface BundleDependencies {
  /** package.json のあるディレクトリ。Git のリポジトリの最上位でなくてもよい。 */
  root: string;
  home: string;
  output(message: string): void;
  wrangler(args: string[], options: { cwd: string; home: string }): CommandResult;
}

/** 作っている間に変わっていないことを確かめるための控え。 */
interface SourceState {
  commit: string;
  /** root の中の、未 commit の変更があるファイルと、その中身を表す値。 */
  uncommitted: Map<string, string>;
}

interface BuildInput {
  version: string;
  wranglerVersion: string;
  nodeMinimum: string;
  publicPaths: string[];
}

export function parseBundleArgs(args: string[]): BundleOptions {
  const [option, value] = args;
  if (args.length === 2 && isValue(value)) {
    if (option === "--out") return { mode: "build", out: value };
    if (option === "--check") return { mode: "check", directory: value };
    if (option === "--verify") return { mode: "verify", directory: value };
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
    else if (options.mode === "check") await check(resolve(options.directory), workspace, dependencies);
    else await build(resolve(options.out), workspace, dependencies);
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

async function build(out: string, workspace: string, dependencies: BundleDependencies): Promise<void> {
  const { version } = await readPackage(dependencies.root);
  const directory = join(out, bundleName(version));
  await assertAbsent(directory);
  const files = await buildFiles(workspace, dependencies);
  await writeOutput(directory, files);
  dependencies.output(`一式: ${directory}`);
  report(files, dependencies);
}

/** 今のソースから作り直し、directory の一式とファイルの集合も中身も同じことを確かめる。一式にも、ほかの場所にも書かない。 */
async function check(directory: string, workspace: string, dependencies: BundleDependencies): Promise<void> {
  if (!await isDirectory(directory)) throw new Error(`一式のディレクトリがありません: ${directory}\n${REBUILD_HINT}`);
  // 空のディレクトリが有っても比べるところまで進み、違うファイルと一緒に示す。
  const emptyDirectories: string[] = [];
  const existing = await readBundle(directory, emptyDirectories);
  const files = await buildFiles(workspace, dependencies);
  const different = differentPaths(existing, files);
  if (different.length > 0 || emptyDirectories.length > 0) {
    const lines = different.map((path) => {
      if (!files.has(path)) return `- 余分なファイル: ${path}`;
      return existing.has(path) ? `- 中身が違うファイル: ${path}` : `- 足りないファイル: ${path}`;
    });
    lines.push(...emptyDirectories.sort().map((path) => `- 空のディレクトリ: ${path}`));
    throw new Error([`入っている一式が、今のソースから作ったものと違います: ${directory}`, ...lines, REBUILD_HINT].join("\n"));
  }
  report(files, dependencies);
  dependencies.output("入っている一式は、今のソースから作ったものと同じです");
}

/**
 * 作業ツリーから一式を組み立て、全部の検査に通ったものだけを返す。workspace の外には書かない。
 * wrangler は、--outdir を渡しても config のあるディレクトリに .wrangler/ を作るため、元の場所では起動せず、作業ツリーの写しで起動する。
 */
async function buildFiles(workspace: string, dependencies: BundleDependencies): Promise<BundleFiles> {
  const { root } = dependencies;
  const packageJson = await readPackage(root);
  const sourceState = readSourceState(root, workspace);
  const wranglerPackage = await readWranglerPackage(root);
  if (wranglerPackage.version !== packageJson.devDependencies.wrangler) {
    throw new Error(`導入済みの wrangler(${wranglerPackage.version})が package.json の指定(${packageJson.devDependencies.wrangler})と違います`);
  }
  const input: BuildInput = {
    version: packageJson.version,
    wranglerVersion: wranglerPackage.version,
    nodeMinimum: minimumNodeVersion(wranglerPackage.engines.node),
    publicPaths: listFiles(root, ["--cached", "--", "public"]),
  };
  // 一式に入れられないファイルを追跡しているなら、wrangler を起動する前に止める。
  assertPassed("一式に入れるファイルの検査", pathProblems(input.publicPaths));
  // 写しでも同じ検査をするが、使えない config は、消える写しではなく元の場所のパスで知らせる。
  createDeployConfig(await readJson(join(root, "wrangler.jsonc")));

  // 1 回目と 2 回目は、場所(絶対パスと深さ)も .dev.vars の値も違う。場所や手元の値が一式に混ざるなら、差が出る。
  const first = join(workspace, "first");
  const files = await assemble(await copySource(root, join(first, "source"), "first-build"), first, input, dependencies);
  await selfCheck(files, workspace, dependencies);
  const second = join(workspace, "second", "elsewhere");
  const rebuilt = await assemble(await copySource(root, join(second, "source"), "second-build"), second, input, dependencies);
  // ソースが変わったままなら、2 回の差ではなく、そのことを知らせる。
  assertSourceUnchanged(root, workspace, sourceState);
  const different = differentPaths(files, rebuilt);
  if (different.length > 0) {
    throw new Error(
      `別の場所で作り直すと、一式が一致しません: ${different.join("、")}\n` +
      "作っている間にソースを書き換えたのなら、変更が終わってから、もう一度実行します",
    );
  }
  return files;
}

/**
 * 出力先の中の一時名のディレクトリに書き切ってから、最終名へ移す。
 * 途中で失敗しても中断されても、最終名には書きかけのものが現れない。失敗したときは、一時名のディレクトリを消す。
 */
async function writeOutput(directory: string, files: BundleFiles): Promise<void> {
  const out = dirname(directory);
  const name = basename(directory);
  await mkdir(out, { recursive: true });
  const staging = await mkdtemp(join(out, `.${name}.tmp-`));
  try {
    const staged = join(staging, name);
    await writeBundle(staged, files);
    // rename は既にある空のディレクトリを置き換えるため、作っている間にほかが作ったものが無いことを、移す直前にも確かめる。
    await assertAbsent(directory);
    await rename(staged, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function assertAbsent(path: string): Promise<void> {
  if (await exists(path)) throw new Error(`既にあるため、上書きしません: ${path}`);
}

/**
 * root の中のソースの状態を読む。未 commit の変更があるファイルのほかは、commit とバイト単位で同じことを確かめる。
 * Git が変更なしとみなす変換(改行など)が、気づかれないまま一式に入るのを防ぐ。
 */
function readSourceState(root: string, workspace: string): SourceState {
  const commit = git(root, ["rev-parse", "HEAD"]).trim();
  // git diff は既定では、リポジトリ全体の変更を最上位からのパスで返す。--relative で、root の中だけを root からのパスで得る。
  // 名前の変更をまとめると元の名前が出ないため、--no-renames で両方を出す。
  const changed = git(root, ["diff", "--name-only", "--relative", "--no-renames", "-z", "HEAD"], { indexFile: copyIndex(root, workspace) })
    .split("\0").filter((path) => path !== "");
  assertCommittedBytes(root, new Set(changed));
  return { commit, uncommitted: new Map(changed.map((path): [string, string] => [path, workingTreeMark(join(root, path))])) };
}

/**
 * index の写しを workspace に作り、そのパスを返す。
 * git diff は、更新時刻だけが変わったファイルを見つけると、GIT_OPTIONAL_LOCKS=0 でも index を書き直す。元の index を変えないよう、写しを読ませる。
 */
function copyIndex(root: string, workspace: string): string {
  const index = resolve(root, git(root, ["rev-parse", "--git-path", "index"]).replace(/\r?\n$/, ""));
  const copy = join(workspace, "index");
  copyFileSync(index, copy);
  // Git は、index より後に変わったかもしれないファイルだけ、中身まで比べる。写しの時刻が元より新しいと見逃すため、元の時刻(秒未満は切り捨て)にする。
  const time = Math.floor(statSync(index).mtimeMs / 1000);
  utimesSync(copy, time, time);
  return copy;
}

/**
 * 組み立ての後に、始めと同じ検査をもう一度行う。作っている間に HEAD や追跡しているファイルが変わったままなら、
 * どの状態から作った一式か分からないため、何も書き出さずに止める。
 */
function assertSourceUnchanged(root: string, workspace: string, before: SourceState): void {
  let after: SourceState;
  try {
    after = readSourceState(root, workspace);
  } catch (error) {
    throw new Error(`${CHANGED_DURING_BUILD}\n${error instanceof Error ? error.message : "始めと同じ検査に通りません"}`);
  }
  if (after.commit !== before.commit) throw new Error(`${CHANGED_DURING_BUILD}\nHEAD の commit が、始めに確かめたものと違います`);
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
function assertCommittedBytes(root: string, changed: ReadonlySet<string>): void {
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
  // --stdin-paths は、相対パスを cwd ではなくリポジトリの最上位から解釈するため、絶対パスで渡す。
  const input = entries.map(({ path }) => `${join(root, path)}\n`).join("");
  const hashes = git(root, ["hash-object", "--no-filters", "--stdin-paths"], { input }).split("\n");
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
  files.set("LICENSE", await readRegularFile(sourceRoot, "LICENSE"));
  files.set("wrangler.jsonc", new TextEncoder().encode(serializeJson(deployConfig)));
  for (const path of input.publicPaths) files.set(path, await readRegularFile(sourceRoot, path));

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
      throw new Error(`許可リストのバージョンかライセンスが、導入済みのものと違います: ${name}`);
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
 * ビルドに使う作業ツリーの写しを directory に作り、directory を返す。node_modules は導入済みのものへの symlink にする。
 * .dev.vars には、元の場所のものではなく localValue を書く。
 */
async function copySource(root: string, directory: string, localValue: string): Promise<string> {
  await copyWorkingTree(root, directory);
  await symlink(join(root, "node_modules"), join(directory, "node_modules"));
  await writeFile(
    join(directory, ".dev.vars"),
    ["SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"].map((key) => `${key}=${localValue}\n`).join(""),
    { flag: "wx" },
  );
  return directory;
}

/** 片方にしか無いか、中身が違うファイルのパス。 */
function differentPaths(left: BundleFiles, right: BundleFiles): string[] {
  return [...new Set([...left.keys(), ...right.keys()])].filter((path) => {
    const one = left.get(path);
    const other = right.get(path);
    return one === undefined || other === undefined || sha256(one) !== sha256(other);
  }).sort();
}

/** ビルドのソースとして写すファイルか。node_modules は導入済みのものを使い、手元の秘密の値を置くファイルは写さない。 */
function isBuildSource(path: string): boolean {
  // symlink の node_modules は .gitignore の「node_modules/」に当たらず、一覧に出てくる。
  return path !== "node_modules" && !isLocalSecretFile(path);
}

/** 作業ツリーのファイル(追跡しているものと、無視していない未追跡のもの)を directory に写す。 */
async function copyWorkingTree(root: string, directory: string): Promise<void> {
  for (const path of listFiles(root, ["--cached", "--others", "--exclude-standard"])) {
    if (!isBuildSource(path) || !await exists(join(root, path))) continue;
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await cp(join(root, path), join(directory, path), { verbatimSymlinks: true });
  }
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

/**
 * ディレクトリの全ファイルを読む。通常のファイルとディレクトリ以外、空のディレクトリは受け付けない。
 * emptyDirectories を渡すと、空のディレクトリでは止まらず、そのパスをそこに足す。
 */
export async function readBundle(directory: string, emptyDirectories?: string[]): Promise<BundleFiles> {
  const files: BundleFiles = new Map();
  const visit = async (prefix: string): Promise<void> => {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true });
    if (entries.length === 0) {
      if (emptyDirectories === undefined) throw new Error(`一式に空のディレクトリがあります: ${prefix || "."}`);
      emptyDirectories.push(prefix || ".");
    }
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

async function readPackage(root: string): Promise<{ version: string; devDependencies: { wrangler: string } }> {
  return await readJson(join(root, "package.json")) as { version: string; devDependencies: { wrangler: string } };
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

/** path は sourceRoot からの相対パス。sourceRoot は消える写しのため、エラーには相対パスだけを示す。 */
async function readRegularFile(sourceRoot: string, path: string): Promise<Uint8Array> {
  const file = join(sourceRoot, path);
  if (!await exists(file) || !(await lstat(file)).isFile()) throw new Error(`通常のファイルがありません: ${path}`);
  return readFile(file);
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

async function isDirectory(path: string): Promise<boolean> {
  return await exists(path) && (await lstat(path)).isDirectory();
}

function listFiles(root: string, args: string[]): string[] {
  return git(root, ["ls-files", "-z", ...args]).split("\0").filter((path) => path !== "");
}

function git(root: string, args: string[], { input, indexFile }: { input?: string; indexFile?: string } = {}): string {
  const env = { ...gitEnvironment(), ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }) };
  const result = run("git", args, { cwd: root, env, input });
  if (result.code !== 0) throw new Error(`git ${args[0]} に失敗しました: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * Git に渡す環境変数。親の環境変数から、対象を cwd のリポジトリ以外に向けるものを除く。
 * 残すと、root ではないリポジトリを読み、その index を書き換えることがある(Git のフックの中から実行したときなど)。
 * GIT_OPTIONAL_LOCKS=0 は、読むだけの命令に、省ける index の更新をさせない(git diff には効かないため、copyIndex も使う)。
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = { ...env, GIT_OPTIONAL_LOCKS: "0" };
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
