import type { Env } from "../env";
import { hexToBytes } from "../auth/credentials";
import { requireUpload } from "./auth";
import { errorResponse } from "../http/errors";
import { LIBRARY_KEY, manifestKey, mediaKey } from "../protocol/keys";
import { stableJson } from "../protocol/stable-json";
import { validateLibrary, validateManifest, type ValidationResult } from "../protocol/validate";
import type { ObjectMetadata, ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";
import { APP_VERSION } from "../version";

export const MEDIA_LIMIT = 94_371_840;
export const JSON_LIMIT = 1_048_576;

export async function capabilities(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  return json({
    api: { major: 1 },
    schemas: { manifest: { major: 1, latest: "1.1" }, library: { major: 1, latest: "1.0" } },
    limits: { media_bytes: MEDIA_LIMIT, json_bytes: JSON_LIMIT },
    media: { content_types: ["audio/mpeg"], hash: "SHA-256", conditional_json_put: true },
    features: { pan_split: true, password_reset: true },
    app: { version: APP_VERSION },
  });
}

export async function uploadMedia(request: Request, env: Env, store: ObjectStore, songId: string, asset: string): Promise<Response> {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  const key = mediaKey(songId, asset);
  if (key === undefined) return errorResponse("INVALID_OBJECT_PATH");
  if (request.method === "HEAD") {
    try {
      const object = await store.head(key);
      return object === null ? errorResponse("NOT_FOUND") : mediaMetadata(object);
    } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  }
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) <= 0) return errorResponse("BAD_REQUEST");
  const length = Number(lengthHeader);
  if (!Number.isSafeInteger(length)) return errorResponse("BAD_REQUEST");
  if (length > MEDIA_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  if (request.headers.get("Content-Type") !== "audio/mpeg") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const digest = request.headers.get("X-Bunri-Content-SHA256");
  let checksum: Uint8Array;
  try { checksum = hexToBytes(digest ?? "", 32); } catch { return errorResponse("BAD_REQUEST"); }
  if (request.body === null) return errorResponse("BAD_REQUEST");
  let existed: ObjectMetadata | null;
  try { existed = await store.head(key); } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  const fixedLength = new FixedLengthStream(length);
  const pipeAbort = new AbortController();
  const pipe = request.body.pipeTo(fixedLength.writable, { signal: pipeAbort.signal });
  const put = Promise.resolve().then(() => store.put(key, fixedLength.readable, {
    contentType: "audio/mpeg",
    customMetadata: { sha256: digest!, size: String(length) },
    sha256: checksum,
  }));
  void put.catch(() => pipeAbort.abort());
  const [pipeResult, putResult] = await Promise.allSettled([pipe, put]);
  const failures = [pipeResult, putResult].filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.some((result) => isFixedLengthMismatch(result.reason))) return errorResponse("CONTENT_MISMATCH");
  if (putResult.status === "rejected") return errorResponse(isChecksumMismatch(putResult.reason) ? "CONTENT_MISMATCH" : "STORAGE_UNAVAILABLE");
  if (pipeResult.status === "rejected") return errorResponse("STORAGE_UNAVAILABLE");
  const stored = putResult.value;
  if (isPreconditionFailure(stored)) return errorResponse("PRECONDITION_FAILED");
  if (stored.size !== length || stored.customMetadata.sha256 !== digest || stored.customMetadata.size !== String(length)) return errorResponse("STORAGE_UNAVAILABLE");
  return mediaUploadMetadata(stored, existed === null ? 201 : 200);
}

function isFixedLengthMismatch(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes("FixedLengthStream did not see all expected bytes before close()")
    || error.message.includes("Attempt to write too many bytes through a FixedLengthStream")
  );
}

function isChecksumMismatch(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes("The SHA-256 checksum you specified did not match what we received")
    || error.message === "checksum mismatch"
  );
}

export async function uploadJson(request: Request, env: Env, store: ObjectStore, kind: "manifest" | "library", songId?: string): Promise<Response> {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  const key = kind === "library" ? LIBRARY_KEY : manifestKey(songId ?? "");
  if (key === undefined) return errorResponse("INVALID_OBJECT_PATH");
  let current: ObjectMetadata | null;
  try { current = await store.head(key); } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  if (request.method === "HEAD") return current === null ? errorResponse("NOT_FOUND") : jsonMetadata(current);
  if (request.method === "GET") {
    try {
      const object = await store.get(key);
      if (object === null) return errorResponse("NOT_FOUND");
      if (isPreconditionFailure(object)) return errorResponse("PRECONDITION_FAILED");
      return new Response(object.body, { headers: readJsonHeaders(object) });
    } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  }
  const length = contentLength(request, JSON_LIMIT);
  if (length instanceof Response) return length;
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const ifMatch = request.headers.get("If-Match");
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifMatch !== null && ifNoneMatch !== null) return errorResponse("PRECONDITION_FAILED");
  if (ifMatch === null && ifNoneMatch === null) return errorResponse("PRECONDITION_REQUIRED");
  if (ifMatch !== null && (!/^"[^"\r\n]+"$/.test(ifMatch) || ifMatch.startsWith("W/"))) return errorResponse("BAD_REQUEST");
  if (ifNoneMatch !== null && ifNoneMatch !== "*") return errorResponse("BAD_REQUEST");
  if ((current === null && ifMatch !== null) || (current !== null && ifNoneMatch !== null)) return errorResponse("PRECONDITION_FAILED");
  let text: string;
  try {
    text = await request.text();
    if (new TextEncoder().encode(text).length > JSON_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  } catch { return errorResponse("BAD_REQUEST"); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return errorResponse("BAD_REQUEST"); }
  const validation: ValidationResult<unknown> = kind === "library" ? validateLibrary(value) : validateManifest(value, songId);
  if (!validation.ok) return errorResponse(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
  const condition = current === null ? { doesNotExist: true as const } : { etagMatches: current.etag };
  if (current !== null && ifMatch !== current.httpEtag) return errorResponse("PRECONDITION_FAILED");
  try {
    const stored = await store.put(key, stableJson(value), { contentType: "application/json; charset=utf-8", onlyIf: condition });
    if (isPreconditionFailure(stored)) return errorResponse("PRECONDITION_FAILED");
    return jsonMetadata(stored, current === null ? 201 : 200);
  } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
}

function contentLength(request: Request, limit: number): number | Response {
  const value = request.headers.get("Content-Length");
  if (value === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) return errorResponse("BAD_REQUEST");
  return Number(value) > limit ? errorResponse("PAYLOAD_TOO_LARGE") : Number(value);
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

function mediaMetadata(object: ObjectMetadata, status = 200): Response {
  const headers = new Headers({ "Content-Length": String(object.size), "Content-Type": "audio/mpeg", ETag: object.httpEtag, "Cache-Control": "no-store" });
  if (/^[0-9a-f]{64}$/.test(object.customMetadata.sha256 ?? "") && object.customMetadata.size === String(object.size)) headers.set("X-Bunri-Content-SHA256", object.customMetadata.sha256!);
  return new Response(null, { status, headers });
}

function mediaUploadMetadata(object: ObjectMetadata, status: number): Response {
  const headers = new Headers({ "Content-Length": "0", ETag: object.httpEtag, "Cache-Control": "no-store" });
  if (/^[0-9a-f]{64}$/.test(object.customMetadata.sha256 ?? "") && object.customMetadata.size === String(object.size)) headers.set("X-Bunri-Content-SHA256", object.customMetadata.sha256!);
  return new Response(null, { status, headers });
}

function jsonMetadata(object: ObjectMetadata, status = 200): Response {
  return new Response(null, { status, headers: readJsonHeaders(object) });
}

function readJsonHeaders(object: ObjectMetadata): Headers {
  return new Headers({ "Content-Type": "application/json; charset=utf-8", "Content-Length": String(object.size), ETag: object.httpEtag, "Cache-Control": "private, max-age=0, must-revalidate" });
}
