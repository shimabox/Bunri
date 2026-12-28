import type { Env } from "../env";
import { requireSession } from "./auth";
import { errorResponse } from "../http/errors";
import { LIBRARY_KEY, manifestKey } from "../protocol/keys";
import { stableJson } from "../protocol/stable-json";
import { validateLibrary, validateManifest } from "../protocol/validate";
import type { ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";

export async function readDocument(request: Request, env: Env, store: ObjectStore, kind: "library" | "manifest", songId?: string): Promise<Response> {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  const key = kind === "library" ? LIBRARY_KEY : manifestKey(songId ?? "");
  if (key === undefined) return errorResponse("INVALID_OBJECT_PATH");
  try {
    const object = await store.get(key);
    if (object === null) return errorResponse("NOT_FOUND");
    if (isPreconditionFailure(object)) return errorResponse("STORAGE_UNAVAILABLE");
    let value: unknown;
    try { value = JSON.parse(await new Response(object.body).text()); } catch { return errorResponse("INVALID_DOCUMENT"); }
    const validation = kind === "library" ? validateLibrary(value) : validateManifest(value, songId);
    if (!validation.ok) return errorResponse(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
    const body = stableJson(value);
    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(new TextEncoder().encode(body).length),
        ETag: object.httpEtag,
        "Cache-Control": "private, max-age=0, must-revalidate",
      },
    });
  } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
}
