import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { stableJson } from "../src/protocol/stable-json";

interface SmokeOptions { baseUrl: string; uploadTokenStdin: boolean }
export interface SmokeDependencies {
  fetch(request: Request): Promise<Response>;
  read(path: URL): Promise<Uint8Array>;
  token(fromStdin: boolean): Promise<string>;
  output(message: string): void;
  sleep?(milliseconds: number): Promise<void>;
}

interface AuthVector { salt: string; iterations: number; dk_len: number; derived_key: string }

const LOGIN_RETRY_LIMIT = 3;
const LOGIN_RETRY_MAX_SECONDS = 60;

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

export function parseSmokeArgs(args: string[]): SmokeOptions {
  if (args.length < 2 || args[0] !== "--base-url" || args.length > 3 || (args.length === 3 && args[2] !== "--upload-token-stdin")) {
    throw new Error("使い方: npm run smoke -- --base-url <URL> [--upload-token-stdin]");
  }
  let url: URL;
  try { url = new URL(args[1]!); } catch { throw new Error("スモークテストの base URL が正しくありません"); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("HTTP のループバックを除き HTTPS を使用し、userinfo、query、fragment は指定しないでください");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return { baseUrl: url.href.replace(/\/$/, ""), uploadTokenStdin: args[2] === "--upload-token-stdin" };
}

export async function runSmoke(args: string[], dependencies: SmokeDependencies): Promise<void> {
  const options = parseSmokeArgs(args);
  dependencies.output("注意: fixture スモークテストは fixture の楽曲を変更します。ローカル状態または破棄可能なデプロイだけで使用してください。");
  const token = (await dependencies.token(options.uploadTokenStdin)).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("入力されたアップロードトークンが正しくありません");
  const vector = JSON.parse(new TextDecoder().decode(await dependencies.read(new URL("../fixtures/auth-v1/vectors.json", import.meta.url))));
  const manifestFixture = JSON.parse(new TextDecoder().decode(await dependencies.read(new URL("../fixtures/protocol-v1/valid/manifest-v1.json", import.meta.url))));
  const libraryFixture = JSON.parse(new TextDecoder().decode(await dependencies.read(new URL("../fixtures/protocol-v1/valid/library-v1.json", import.meta.url))));
  const manifestBytes = new TextEncoder().encode(stableJson(manifestFixture));
  const libraryBytes = new TextEncoder().encode(stableJson(libraryFixture));
  const media = await dependencies.read(new URL("../fixtures/protocol-v1/media/sample.mp3", import.meta.url));
  const songId = manifestFixture.song_id as string;
  const asset = "guitar.mp3";
  const base = options.baseUrl;
  const origin = new URL(base).origin;

  const params = await ok(dependencies.fetch(new Request(`${base}/api/v1/auth/params`)), 200, "認証パラメータ");
  const parameterBody = await params.json() as { kdf?: { name?: string; iterations?: number; salt?: string; dk_len?: number } };
  if (
    parameterBody.kdf?.name !== "PBKDF2-HMAC-SHA256" ||
    parameterBody.kdf.iterations !== vector.vectors[0].iterations ||
    parameterBody.kdf.salt !== vector.vectors[0].salt ||
    parameterBody.kdf.dk_len !== vector.vectors[0].dk_len
  ) throw new Error("スモークテストの検証に失敗しました: KDF パラメータが一致しません");
  const loginBody = JSON.stringify({ derived_key: vector.vectors[0].derived_key });
  const login = await ok(dependencies.fetch(new Request(`${base}/api/v1/session`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(loginBody)) }, body: loginBody })), 204, "ログイン");
  const cookie = login.headers.get("Set-Cookie")?.split(";", 1)[0];
  if (cookie === undefined) throw new Error("スモークテストの検証に失敗しました: ログイン Cookie がありません");
  const uploadHeaders = { Authorization: `Bearer ${token}` };
  const capabilities = await ok(dependencies.fetch(new Request(`${base}/api/v1/upload/capabilities`, { headers: uploadHeaders })), 200, "capabilities の取得");
  const capabilityBody = await capabilities.json() as {
    api?: { major?: number };
    schemas?: { manifest?: { major?: number }; library?: { major?: number } };
    limits?: { media_bytes?: number; json_bytes?: number };
    media?: { content_types?: unknown; hash?: string; conditional_json_put?: boolean };
  };
  if (
    capabilityBody.api?.major !== 1 ||
    capabilityBody.schemas?.manifest?.major !== 1 ||
    capabilityBody.schemas?.library?.major !== 1 ||
    capabilityBody.limits?.media_bytes !== 94_371_840 ||
    capabilityBody.limits?.json_bytes !== 1_048_576 ||
    !Array.isArray(capabilityBody.media?.content_types) ||
    capabilityBody.media.content_types.length !== 1 ||
    capabilityBody.media.content_types[0] !== "audio/mpeg" ||
    capabilityBody.media.hash !== "SHA-256" ||
    capabilityBody.media.conditional_json_put !== true
  ) throw new Error("スモークテストの検証に失敗しました: capabilities が一致しません");

  const firstUpload = await uploadFixture(dependencies, base, songId, asset, media, manifestBytes, libraryBytes, uploadHeaders);
  const secondUpload = await uploadFixture(dependencies, base, songId, asset, media, manifestBytes, libraryBytes, uploadHeaders);
  if (secondUpload.mediaPut || secondUpload.manifestPut || secondUpload.libraryPut) throw new Error("スモークテストの検証に失敗しました: 変更のない upload が省略されませんでした");
  if (firstUpload.mediaEtag !== secondUpload.mediaEtag || firstUpload.manifestEtag !== secondUpload.manifestEtag || firstUpload.libraryEtag !== secondUpload.libraryEtag) {
    throw new Error("スモークテストの検証に失敗しました: 変更のない upload で ETag が変わりました");
  }

  const sessionHeaders = { Cookie: cookie };
  const manifestRead = await ok(dependencies.fetch(new Request(`${base}/api/v1/tracks/${songId}/manifest`, { headers: sessionHeaders })), 200, "manifest の読み取り");
  if (!bytesEqual(new Uint8Array(await manifestRead.arrayBuffer()), manifestBytes)) throw new Error("スモークテストの検証に失敗しました: manifest が fixture と一致しません");
  const libraryRead = await ok(dependencies.fetch(new Request(`${base}/api/v1/library`, { headers: sessionHeaders })), 200, "library の読み取り");
  const library = JSON.parse(await libraryRead.text()) as { songs?: Array<{ song_id?: string }> };
  if (!library.songs?.some((song) => song.song_id === songId)) throw new Error("スモークテストの検証に失敗しました: library に fixture の楽曲がありません");
  const mediaReadUrl = `${base}/api/v1/media/${songId}/${asset}`;
  const full = await ok(dependencies.fetch(new Request(mediaReadUrl, { headers: sessionHeaders })), 200, "メディア全体の読み取り");
  if (!bytesEqual(new Uint8Array(await full.arrayBuffer()), media)) throw new Error("スモークテストの検証に失敗しました: メディア全体の byte が一致しません");
  const ranged = await ok(dependencies.fetch(new Request(mediaReadUrl, { headers: { ...sessionHeaders, Range: "bytes=1-3" } })), 206, "メディアの Range 読み取り");
  if (ranged.headers.get("Content-Range") !== `bytes 1-3/${media.length}` || !bytesEqual(new Uint8Array(await ranged.arrayBuffer()), media.slice(1, 4))) throw new Error("スモークテストの検証に失敗しました: Range レスポンスが一致しません");
  const mediaHead = await ok(dependencies.fetch(new Request(mediaReadUrl, { method: "HEAD", headers: sessionHeaders })), 200, "メディアの HEAD");
  if ((await mediaHead.arrayBuffer()).byteLength !== 0) throw new Error("スモークテストの検証に失敗しました: メディアの HEAD が body を返しました");

  const deleteRequest = () => new Request(`${base}/api/v1/tracks/${songId}`, {
    method: "DELETE",
    headers: uploadHeaders,
  });
  await ok(dependencies.fetch(deleteRequest()), 204, "fixture 曲の削除");
  const emptyLibrary = await ok(dependencies.fetch(new Request(`${base}/api/v1/library`, { headers: sessionHeaders })), 200, "削除後の空の Bunri Pocket");
  const emptyDocument = await emptyLibrary.json() as { songs?: unknown[] };
  if (!Array.isArray(emptyDocument.songs) || emptyDocument.songs.length !== 0) throw new Error("スモークテストの検証に失敗しました: 削除後の Bunri Pocket が空ではありません");
  await ok(dependencies.fetch(deleteRequest()), 204, "fixture 曲の削除再実行");
  const restored = await uploadFixture(dependencies, base, songId, asset, media, manifestBytes, libraryBytes, uploadHeaders);
  if (!restored.mediaPut || !restored.manifestPut || !restored.libraryPut) throw new Error("スモークテストの検証に失敗しました: fixture の再 upload で曲を復元できませんでした");
  const restoredLibrary = await ok(dependencies.fetch(new Request(`${base}/api/v1/library`, { headers: sessionHeaders })), 200, "復元後の Bunri Pocket");
  const restoredDocument = await restoredLibrary.json() as { songs?: Array<{ song_id?: string }> };
  if (!restoredDocument.songs?.some((song) => song.song_id === songId)) throw new Error("スモークテストの検証に失敗しました: 復元後の Bunri Pocket に fixture 曲がありません");
  await ok(dependencies.fetch(new Request(`${base}/api/v1/session`, { method: "DELETE", headers: { ...sessionHeaders, Origin: origin } })), 204, "ログアウト");
  await ok(dependencies.fetch(new Request(`${base}/api/v1/library`)), 401, "ログアウト後の読み取り");

  try {
    await resetPasswordAndRestore(dependencies, base, origin, uploadHeaders, vector.vectors[0], vector.vectors[1]);
  } catch (error) {
    dependencies.output("閲覧パスワードの再設定の確認が途中で失敗しました。ローカルの状態は npm run seed:fixture で fixture の値へ戻せます。");
    throw error;
  }
  dependencies.output("fixture スモークテストが正常に完了しました。");
}

async function resetPasswordAndRestore(dependencies: SmokeDependencies, base: string, origin: string, uploadHeaders: Record<string, string>, fixture: AuthVector, replacement: AuthVector): Promise<void> {
  await ok(dependencies.fetch(passwordResetRequest(base, uploadHeaders, replacement)), 204, "閲覧パスワードの再設定");
  await ok(loginWithRetry(dependencies, base, origin, replacement.derived_key, "再設定後のログイン"), 204, "再設定後のログイン");
  const rejected = await ok(loginWithRetry(dependencies, base, origin, fixture.derived_key, "再設定前の derived key でのログイン"), 401, "再設定前の derived key でのログイン");
  const rejectedBody = await rejected.json().catch(() => undefined) as { error?: { code?: string } } | undefined;
  if (rejectedBody?.error?.code !== "INVALID_CREDENTIALS") throw new Error("スモークテストの検証に失敗しました: 再設定前の derived key が INVALID_CREDENTIALS で拒否されませんでした");
  await ok(dependencies.fetch(passwordResetRequest(base, uploadHeaders, fixture)), 204, "fixture の閲覧パスワードへの再設定");
  await ok(loginWithRetry(dependencies, base, origin, fixture.derived_key, "fixture へ戻した後のログイン"), 204, "fixture へ戻した後のログイン");
}

function passwordResetRequest(base: string, uploadHeaders: Record<string, string>, vector: AuthVector): Request {
  const body = JSON.stringify({
    kdf: { name: "PBKDF2-HMAC-SHA256", iterations: vector.iterations, salt: vector.salt, dk_len: vector.dk_len },
    derived_key: vector.derived_key,
  });
  return new Request(`${base}/api/v1/password/reset`, { method: "POST", headers: { ...uploadHeaders, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }, body });
}

// A password reset leaves the login throttle untouched, so a login right after a rejected one can be answered with 429.
async function loginWithRetry(dependencies: SmokeDependencies, base: string, origin: string, derivedKey: string, label: string): Promise<Response> {
  const body = JSON.stringify({ derived_key: derivedKey });
  const sleep = dependencies.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); }));
  for (let retries = 0; ; retries += 1) {
    const response = await dependencies.fetch(new Request(`${base}/api/v1/session`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }, body }));
    if (response.status !== 429) return response;
    if (retries === LOGIN_RETRY_LIMIT) throw new Error(`スモークテストの検証に失敗しました: ${label} が再試行の後も status 429 を返しました`);
    const retryAfter = response.headers.get("Retry-After") ?? "";
    const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : LOGIN_RETRY_MAX_SECONDS;
    await sleep(Math.min(LOGIN_RETRY_MAX_SECONDS, Math.max(1, seconds)) * 1000);
  }
}

interface UploadResult {
  mediaPut: boolean;
  manifestPut: boolean;
  libraryPut: boolean;
  mediaEtag: string;
  manifestEtag: string;
  libraryEtag: string;
}

async function uploadFixture(dependencies: SmokeDependencies, base: string, songId: string, asset: string, media: Uint8Array, manifest: Uint8Array, library: Uint8Array, headers: Record<string, string>): Promise<UploadResult> {
  const digest = createHash("sha256").update(media).digest("hex");
  const mediaUrl = `${base}/api/v1/upload/media/${songId}/${asset}`;
  const initialMedia = await dependencies.fetch(new Request(mediaUrl, { method: "HEAD", headers }));
  let mediaPut = false;
  if (initialMedia.status === 404 || initialMedia.headers.get("X-Bunri-Content-SHA256") !== digest || initialMedia.headers.get("Content-Length") !== String(media.length)) {
    await ok(dependencies.fetch(new Request(mediaUrl, { method: "PUT", headers: { ...headers, "Content-Type": "audio/mpeg", "Content-Length": String(media.length), "X-Bunri-Content-SHA256": digest }, body: media.slice().buffer })), [200, 201], "メディアの upload");
    mediaPut = true;
  } else if (initialMedia.status !== 200) throw new Error(`スモークテストの検証に失敗しました: メディアの HEAD が ${initialMedia.status} を返しました`);
  const verifiedMedia = await ok(dependencies.fetch(new Request(mediaUrl, { method: "HEAD", headers })), 200, "メディアの検証");
  if (verifiedMedia.headers.get("X-Bunri-Content-SHA256") !== digest || verifiedMedia.headers.get("Content-Length") !== String(media.length)) throw new Error("スモークテストの検証に失敗しました: メディアの metadata が一致しません");
  const mediaEtag = requiredEtag(verifiedMedia, "メディア");
  const manifestResult = await conditionalJson(dependencies, `${base}/api/v1/upload/manifest/${songId}`, manifest, headers, "manifest");
  const libraryResult = await conditionalJson(dependencies, `${base}/api/v1/upload/library`, library, headers, "library");
  return { mediaPut, manifestPut: manifestResult.put, libraryPut: libraryResult.put, mediaEtag, manifestEtag: manifestResult.etag, libraryEtag: libraryResult.etag };
}

async function conditionalJson(dependencies: SmokeDependencies, url: string, bytes: Uint8Array, headers: Record<string, string>, label: string): Promise<{ put: boolean; etag: string }> {
  const head = await dependencies.fetch(new Request(url, { method: "HEAD", headers }));
  let put = true;
  if (head.status === 200) {
    const current = await ok(dependencies.fetch(new Request(url, { headers })), 200, `${label} current read`);
    if (bytesEqual(new Uint8Array(await current.arrayBuffer()), bytes)) put = false;
  }
  const condition = head.status === 404 ? { "If-None-Match": "*" } : head.status === 200 && head.headers.get("ETag") ? { "If-Match": head.headers.get("ETag")! } : undefined;
  if (condition === undefined) throw new Error(`スモークテストの検証に失敗しました: ${label} の HEAD が ${head.status} を返しました`);
  if (put) {
    const requestHeaders = new Headers(headers);
    for (const [name, value] of Object.entries(condition)) requestHeaders.set(name, value);
    requestHeaders.set("Content-Type", "application/json");
    requestHeaders.set("Content-Length", String(bytes.length));
    await ok(dependencies.fetch(new Request(url, { method: "PUT", headers: requestHeaders, body: bytes.slice().buffer })), [200, 201], `${label} upload`);
  }
  const verified = await ok(dependencies.fetch(new Request(url, { method: "HEAD", headers })), 200, `${label} verification`);
  return { put, etag: requiredEtag(verified, label) };
}

function requiredEtag(response: Response, label: string): string {
  const etag = response.headers.get("ETag");
  if (etag === null) throw new Error(`スモークテストの検証に失敗しました: ${label} の ETag がありません`);
  return etag;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

async function ok(promise: Promise<Response>, expected: number | number[], label: string): Promise<Response> {
  const response = await promise;
  const statuses = Array.isArray(expected) ? expected : [expected];
  if (!statuses.includes(response.status)) throw new Error(`スモークテストの検証に失敗しました: ${label} が status ${response.status} を返しました`);
  return response;
}

export async function readToken(fromStdin: boolean, tty: HiddenInputTty = processTty): Promise<string> {
  if (fromStdin || !tty.input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }
  if (!tty.input.isTTY || !tty.output.isTTY || tty.input.setRawMode === undefined) throw new Error("TTY または --upload-token-stdin が必要です");
  tty.output.write("アップロードトークン: ");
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
        if (byte === 3) { reject(new Error("スモークテストを中止しました")); return; }
        if (byte === 10 || byte === 13) { resolve(value); return; }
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
    throw new Error(`${failure.signal} によりスモークテストを終了しました`);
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
  runSmoke(process.argv.slice(2), { fetch, read: (url) => readFile(url), token: readToken, output: console.log })
    .catch((error) => { console.error(error instanceof Error ? error.message : "スモークテストに失敗しました"); process.exitCode = 1; });
}
