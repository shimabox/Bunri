import type { Env } from "../env";
import { requireSession } from "./auth";
import { errorResponse } from "../http/errors";
import { etagListMatches, parseRange, type ByteRange } from "../http/range";
import { mediaKey } from "../protocol/keys";
import type { ObjectMetadata, ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";

export async function readMedia(request: Request, env: Env, store: ObjectStore, songId: string, asset: string): Promise<Response> {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  const key = mediaKey(songId, asset);
  if (key === undefined) return errorResponse("INVALID_OBJECT_PATH");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let head: ObjectMetadata | null;
    try { head = await store.head(key); } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
    if (head === null) return errorResponse("NOT_FOUND");
    const planned = plan(request, head);
    if (planned instanceof Response) return planned;
    if (request.method === "HEAD") return new Response(null, { status: planned.status, headers: planned.headers });
    try {
      const object = await store.get(key, { range: planned.range, onlyIf: { etagMatches: head.etag } });
      if (object === null || isPreconditionFailure(object)) continue;
      return new Response(object.body, { status: planned.status, headers: planned.headers });
    } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  }
  return errorResponse("STORAGE_UNAVAILABLE");
}

function plan(request: Request, object: ObjectMetadata): { status: number; headers: Headers; range?: ByteRange } | Response {
  const base = new Headers({
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "bytes",
    ETag: object.httpEtag,
    "Cache-Control": "private, max-age=0, must-revalidate",
  });
  if (etagListMatches(request.headers.get("If-None-Match"), object.httpEtag)) return new Response(null, { status: 304, headers: base });
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader !== null) {
    const ifRange = request.headers.get("If-Range");
    const useRange = ifRange === null || ifRange === object.httpEtag;
    if (useRange) {
      const range = parseRange(rangeHeader, object.size);
      if (range === undefined) {
        base.set("Content-Range", `bytes */${object.size}`);
        return errorResponse("RANGE_NOT_SATISFIABLE", { headers: base });
      }
      const end = range.offset + range.length - 1;
      base.set("Content-Range", `bytes ${range.offset}-${end}/${object.size}`);
      base.set("Content-Length", String(range.length));
      return { status: 206, headers: base, range };
    }
  }
  base.set("Content-Length", String(object.size));
  return { status: 200, headers: base };
}
