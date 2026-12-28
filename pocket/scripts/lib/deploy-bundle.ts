import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

// 設置用の一式の契約(docs/deploy-bundle.md)。変えるときは schema_version の扱いも見直す。
const SCHEMA_VERSION = 1;
const APP_NAME = "bunri-pocket";
const ENTRY = "index.js";
const CONFIG = "wrangler.jsonc";
const ASSETS_DIR = "public";
const LICENSE = "LICENSE";
const MANIFEST = "manifest.json";
const BUCKET_BINDING = "POCKET_BUCKET";
const SECRETS = ["SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY"];

// 設置用 config に書いてよい項目。wrangler は dry-run でも build.command を実行し、unsafe などの値を診断に表示する。
// 知らない項目を wrangler に渡さないよう、禁止するものではなく許可するものを並べる。
// 元の wrangler.jsonc に項目を足したときは、次を確かめてから、足す理由とともにここに加える。
// - コマンドの実行や、一式の外のファイルの読み込みにつながらない
// - アカウントや環境に固有の値、秘密の値を持たない(どの利用者の設置にも同じ値が使われる)
const ALLOWED_CONFIG_KEYS = [
  "name", "main", "compatibility_date", "preview_urls", "secrets", "r2_buckets", "assets", "ratelimits",
  // ビルド済みの index.js をそのまま送るために、createDeployConfig が足す。
  "no_bundle", "find_additional_modules", "workers_dev",
];
const ALLOWED_SECRETS_KEYS = ["required"];
const ALLOWED_ASSETS_KEYS = ["directory", "binding", "run_worker_first"];
const ALLOWED_RATELIMIT_KEYS = ["name", "namespace_id", "simple"];
const ALLOWED_RATELIMIT_SIMPLE_KEYS = ["limit", "period"];

const EXPECTED_BINDINGS: Readonly<Record<string, string>> = {
  ASSETS: "Assets",
  LOGIN_RATE_LIMITER: "Rate Limit",
  POCKET_BUCKET: "R2 Bucket",
};

export type BundleFiles = Map<string, Uint8Array>;
export type JsonObject = Record<string, unknown>;
export interface BundledPackage { name: string; version: string; license: string }
export interface BundleSource { tag: string | null; commit: string }
export interface CommandResult { code: number; stdout: string; stderr: string }
export interface ForbiddenText { label: string; text: string }
export interface ManifestInput {
  version: string;
  source: BundleSource;
  wranglerVersion: string;
  nodeMinimum: string;
  bundledPackages: readonly BundledPackage[];
  /** manifest.json を除く一式の全ファイル。 */
  files: BundleFiles;
}

/** Worker 本体に含めてよい第三者のパッケージ。ライセンスを確かめてから、版まで指定して足す。 */
export const ALLOWED_BUNDLED_PACKAGES: readonly BundledPackage[] = [];

export function bundleName(version: string): string {
  return `${APP_NAME}-deploy-v${version}`;
}

export function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** リポジトリの wrangler.jsonc から、ビルド済みの index.js をそのまま送る設置用 config を作る。 */
export function createDeployConfig(source: JsonObject): JsonObject {
  const { $schema: _schema, ...rest } = source;
  const config = {
    ...rest,
    main: ENTRY,
    no_bundle: true,
    find_additional_modules: false,
    workers_dev: true,
  };
  const problems = deployConfigProblems(config);
  if (problems.length > 0) throw new Error(`設置用 config を作れません:\n${problems.join("\n")}`);
  return config;
}

/** 問題を列挙する。config の値は秘密かもしれないため、項目の名前と期待する値だけを示し、実際の値は示さない。 */
function deployConfigProblems(config: JsonObject): string[] {
  const problems = unknownConfigKeys(config).map((key) => `${CONFIG} に ${key} を含められません`);
  const expect = (label: string, actual: unknown, expected: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      problems.push(`${CONFIG} の ${label} が ${JSON.stringify(expected)} ではありません`);
    }
  };
  expect("name", config.name, APP_NAME);
  expect("main", config.main, ENTRY);
  expect("no_bundle", config.no_bundle, true);
  expect("find_additional_modules", config.find_additional_modules, false);
  expect("workers_dev", config.workers_dev, true);
  expect("preview_urls", config.preview_urls, false);
  expect("secrets.required", isObject(config.secrets) ? config.secrets.required : undefined, SECRETS);
  expect("r2_buckets", config.r2_buckets, [{ binding: BUCKET_BINDING, bucket_name: APP_NAME }]);
  expect("assets.directory", isObject(config.assets) ? config.assets.directory : undefined, `./${ASSETS_DIR}`);
  // 形が違うと中の項目を確かめられないため、それだけで失敗にする。
  if (!Array.isArray(config.ratelimits) || !config.ratelimits.every((entry) => isObject(entry) && isObject(entry.simple))) {
    problems.push(`${CONFIG} の ratelimits の形が決められた形と違います`);
  }
  return problems;
}

/** 許可する一覧に無い項目の名前を返す。r2_buckets の中は、期待する値との比較で確かめる。 */
function unknownConfigKeys(config: JsonObject): string[] {
  const unknown = (prefix: string, value: unknown, allowed: readonly string[]) =>
    Object.keys(objectOrEmpty(value)).filter((key) => !allowed.includes(key)).map((key) => `${prefix}${key}`);
  const ratelimits: unknown[] = Array.isArray(config.ratelimits) ? config.ratelimits : [];
  return [
    ...unknown("", config, ALLOWED_CONFIG_KEYS),
    ...unknown("secrets.", config.secrets, ALLOWED_SECRETS_KEYS),
    ...unknown("assets.", config.assets, ALLOWED_ASSETS_KEYS),
    ...ratelimits.flatMap((entry, index) => [
      ...unknown(`ratelimits[${index}].`, entry, ALLOWED_RATELIMIT_KEYS),
      ...unknown(`ratelimits[${index}].simple.`, objectOrEmpty(entry).simple, ALLOWED_RATELIMIT_SIMPLE_KEYS),
    ]),
  ];
}

/** 同じ入力からは必ず同じバイト列になる。時刻や環境に依存する値は入れない。 */
export function createManifest(input: ManifestInput): string {
  return serializeJson({
    schema_version: SCHEMA_VERSION,
    app: { name: APP_NAME, version: input.version },
    source: { tag: input.source.tag, commit: input.source.commit },
    wrangler: { version: input.wranglerVersion },
    node: { minimum: input.nodeMinimum },
    entry: ENTRY,
    config: CONFIG,
    assets_dir: ASSETS_DIR,
    resources: { worker_name: APP_NAME, bucket_name: APP_NAME, bucket_binding: BUCKET_BINDING },
    secrets: SECRETS,
    bundled_packages: input.bundledPackages.map(({ name, version, license }) => ({ name, version, license })),
    files: [...input.files]
      .filter(([path]) => path !== MANIFEST)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([path, bytes]) => ({ path, sha256: sha256(bytes), size: bytes.byteLength })),
  });
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** wrangler の engines(`>=X.Y.Z`)から下限を取り出す。ほかの書き方なら、推測せずに失敗する。 */
export function minimumNodeVersion(engines: unknown): string {
  const match = typeof engines === "string" ? /^>=(\d+\.\d+\.\d+)$/.exec(engines) : null;
  if (match === null) throw new Error(`wrangler の engines.node から下限を読み取れません: ${String(engines)}`);
  return match[1]!;
}

/** index.js に含まれる第三者のパッケージを、esbuild が残すモジュールのパスから読み取り、許可リストと突き合わせる。 */
export function matchBundledPackages(
  entry: Uint8Array,
  allowedPackages: readonly BundledPackage[] = ALLOWED_BUNDLED_PACKAGES,
): { packages: BundledPackage[]; unknown: string[] } {
  const names = new Set(Array.from(
    decodeText(entry).matchAll(/node_modules\/((?:@[^/\s"'`]+\/)?[^/\s"'`]+)/g),
    (match) => match[1]!,
  ));
  return {
    packages: allowedPackages.filter(({ name }) => names.has(name)),
    unknown: [...names].filter((name) => !allowedPackages.some((allowed) => allowed.name === name)),
  };
}

/** 一式の中身だけを見て問題を列挙する。空なら合格。 */
export function bundleProblems(files: BundleFiles, options: {
  forbiddenTexts: readonly ForbiddenText[];
  allowedPackages?: readonly BundledPackage[];
}): string[] {
  const allowedPackages = options.allowedPackages ?? ALLOWED_BUNDLED_PACKAGES;
  const problems = [
    ...layoutProblems(files),
    ...textProblems(files, options.forbiddenTexts, allowedPackages),
  ];

  const configText = readText(files, CONFIG);
  const config = parseObject(configText);
  if (config === undefined) problems.push(`${CONFIG} が厳密な JSON のオブジェクトではありません`);
  else {
    problems.push(...deployConfigProblems(config));
    if (configText !== serializeJson(config)) problems.push(`${CONFIG} の書式が決められた形と違います`);
  }

  const manifestText = readText(files, MANIFEST);
  const manifest = parseObject(manifestText);
  if (manifest === undefined) problems.push(`${MANIFEST} が厳密な JSON のオブジェクトではありません`);
  else problems.push(...manifestProblems(manifest, manifestText!, files, allowedPackages));
  return problems;
}

function layoutProblems(files: BundleFiles): string[] {
  const missing = [ENTRY, CONFIG, LICENSE, MANIFEST, `${ASSETS_DIR}/index.html`].filter((required) => !files.has(required));
  return [...missing.map((required) => `${required} がありません`), ...pathProblems(files.keys())];
}

/** 一式に含められないパスを列挙する。ファイルの中身は見ないため、一式を組み立てる前にも使える。 */
export function pathProblems(paths: Iterable<string>): string[] {
  const problems: string[] = [];
  for (const path of paths) {
    const segments = path.split("/");
    const expectedPlace = segments[0] === ASSETS_DIR ? segments.length > 1 : [ENTRY, CONFIG, LICENSE, MANIFEST].includes(path);
    const unsafe = path.includes("\\") || segments.some((segment) => ["", ".", ".."].includes(segment));
    const unwanted = /\.map$/i.test(path) || isLocalSecretFile(path) ||
      segments.some((segment) => segment === ".wrangler" || segment === "node_modules");
    if (!expectedPlace || unsafe || unwanted) problems.push(`一式に含められないファイルです: ${path}`);
  }
  return problems;
}

/**
 * 手元の秘密の値を置くファイル(.env、.dev.vars と、.env.local のような変種)か。どの階層に有っても当たる。
 * 見本(.example)も区別しない。一式にも、作り直しの確認にも要らないため、例外を作らない。
 */
export function isLocalSecretFile(path: string): boolean {
  return path.split("/").some((segment) => /^\.(env|dev\.vars)(\.|$)/i.test(segment));
}

function textProblems(
  files: BundleFiles,
  forbiddenTexts: readonly ForbiddenText[],
  allowedPackages: readonly BundledPackage[],
): string[] {
  const problems: string[] = [];
  const forbidden = [...forbiddenTexts, ...[".dev.vars", ".wrangler/", "node_modules/"].map((text) => ({ label: text, text }))];
  for (const [path, bytes] of files) {
    let content = byteString(bytes);
    if (path === ENTRY) {
      for (const { name } of allowedPackages) content = content.replaceAll(`node_modules/${name}/`, "");
    }
    for (const { label, text } of forbidden) {
      if (content.includes(byteString(new TextEncoder().encode(text)))) problems.push(`${path} に ${label} が含まれています`);
    }
    // ファイルの中に埋め込んだ source map。元のソースやビルドした場所のパスを符号化して持つため、上の検索では見つからない。
    // URL の scheme は大文字と小文字を区別せず、前の空白や制御文字は読み飛ばされるため、間に英数字が無ければ data: の URL として扱う。
    if (/sourceMappingURL=[^a-z0-9]*data:/i.test(content)) problems.push(`${path} に sourceMappingURL=data: が含まれています`);
    // 別の環境で作られた一式では、作った場所のパスを知り得ないため、ホームの一般的な形でも探す。
    if (/\/(?:Users|home)\/[^/\s"'`]+\//.test(content)) {
      problems.push(`${path} にホームディレクトリの形の絶対パスが含まれています`);
    }
  }
  return problems;
}

function manifestProblems(
  manifest: JsonObject,
  manifestText: string,
  files: BundleFiles,
  allowedPackages: readonly BundledPackage[],
): string[] {
  if (manifest.schema_version !== SCHEMA_VERSION) return [`${MANIFEST} の schema_version が ${SCHEMA_VERSION} ではありません`];
  const app = objectOrEmpty(manifest.app);
  const source = objectOrEmpty(manifest.source);
  const wranglerVersion = objectOrEmpty(manifest.wrangler).version;
  const nodeMinimum = objectOrEmpty(manifest.node).minimum;
  const problems = filesProblems(manifest.files, files);

  if (!isVersion(app.version)) problems.push(`${MANIFEST} の app.version が X.Y.Z の形ではありません`);
  if (source.tag !== null && source.tag !== `v${String(app.version)}`) problems.push(`${MANIFEST} の source.tag が app.version と一致しません`);
  if (typeof source.commit !== "string" || !/^[0-9a-f]{40}$/.test(source.commit)) problems.push(`${MANIFEST} の source.commit が 40 桁の commit ではありません`);
  if (!isVersion(wranglerVersion)) problems.push(`${MANIFEST} の wrangler.version が X.Y.Z の形ではありません`);
  if (!isVersion(nodeMinimum)) problems.push(`${MANIFEST} の node.minimum が X.Y.Z の形ではありません`);

  const { packages: bundledPackages, unknown } = matchBundledPackages(files.get(ENTRY) ?? new Uint8Array(), allowedPackages);
  for (const name of unknown) problems.push(`${ENTRY} に許可リストに無いパッケージが含まれています: ${name}`);
  if (problems.length > 0) return problems;

  // 項目の過不足、並び、固定の値を、あるべき manifest を作り直したバイト列との比較でまとめて確かめる。
  const expected = createManifest({
    version: app.version as string,
    source: { tag: source.tag as string | null, commit: source.commit as string },
    wranglerVersion: wranglerVersion as string,
    nodeMinimum: nodeMinimum as string,
    bundledPackages,
    files,
  });
  return manifestText === expected ? [] : [`${MANIFEST} の項目、並び、書式のどれかが決められた形と違います`];
}

function filesProblems(value: unknown, files: BundleFiles): string[] {
  if (!Array.isArray(value)) return [`${MANIFEST} の files が配列ではありません`];
  const problems: string[] = [];
  const listed = new Set<string>();
  for (const entry of value.map(objectOrEmpty)) {
    const path = String(entry.path);
    listed.add(path);
    const bytes = files.get(path);
    if (bytes === undefined) { problems.push(`${MANIFEST} にあるファイルが一式にありません: ${path}`); continue; }
    if (entry.size !== bytes.byteLength) problems.push(`大きさが ${MANIFEST} と違います: ${path}`);
    if (entry.sha256 !== sha256(bytes)) problems.push(`SHA-256 が ${MANIFEST} と違います: ${path}`);
  }
  for (const path of files.keys()) {
    if (path !== MANIFEST && !listed.has(path)) problems.push(`${MANIFEST} に無いファイルです: ${path}`);
  }
  return problems;
}

/**
 * `wrangler deploy --dry-run` の結果の問題を列挙する。空なら合格。
 * wrangler の出力は設定の値を含むことがあるため、問題の文言には、終了コードとこのファイルの定数だけを使い、出力の文字列を入れない。
 */
export function dryRunProblems(result: CommandResult): string[] {
  const problems: string[] = [];
  if (result.code !== 0) problems.push(`wrangler の dry-run が終了コード ${result.code} で失敗しました`);
  if (/warning/i.test(`${result.stdout}\n${result.stderr}`)) problems.push("wrangler の dry-run が警告を出しました");
  if (!result.stdout.includes("--dry-run: exiting now.")) problems.push("wrangler の dry-run が最後まで進んでいません");
  // 表の行は「env.名前 (値)      種類」。読み取れない行も、想定に無い行として数え、見落とさない。
  const rows = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("env.")).map((line) => {
    const match = /^env\.(\S+)(?: \(.*\))?\s{2,}(\S.*?)\s*$/.exec(line);
    return match === null ? null : `${match[1]}: ${match[2]}`;
  });
  const expected = Object.entries(EXPECTED_BINDINGS).map(([name, type]) => `${name}: ${type}`);
  const missing = expected.filter((binding) => !rows.includes(binding));
  const unexpected = rows.length - (expected.length - missing.length);
  if (missing.length > 0 || unexpected > 0) {
    problems.push(`binding が想定と違います(想定: ${expected.join("、")} / 無いもの: ${missing.join("、") || "なし"} / 想定に無い行: ${unexpected} 件)`);
  }
  return problems;
}

/** 所有者や時刻を固定した tar.gz を作る。OS の tar が足す属性に左右されないよう、自前で組み立てる。 */
export function createTarGz(directory: string, files: BundleFiles): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [path, bytes] of [...files].sort(([left], [right]) => (left < right ? -1 : 1))) {
    blocks.push(tarHeader(`${directory}/${path}`, bytes.byteLength), bytes, new Uint8Array((512 - (bytes.byteLength % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

function tarHeader(path: string, size: number): Uint8Array {
  if (Buffer.byteLength(path) > 100) throw new Error(`パスが長すぎて tar に入れられません: ${path}`);
  const header = Buffer.alloc(512);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(path, 0);
  header.write(octal(0o644, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(size, 12), 124);
  header.write(octal(0, 12), 136);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\x0000", 257);
  const checksum = header.reduce((sum: number, byte: number) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** 画像などのバイナリも文字列として探せるよう、1 バイトを 1 文字に対応させる。 */
function byteString(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

function readText(files: BundleFiles, path: string): string | undefined {
  const bytes = files.get(path);
  return bytes === undefined ? undefined : decodeText(bytes);
}

function parseObject(text: string | undefined): JsonObject | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function objectOrEmpty(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
}
