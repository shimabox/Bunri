import type { Env } from "../env";
import { requireSession } from "./auth";
import type { ObjectStore } from "../storage/object-store";
import { APP_VERSION } from "../version";

export async function appVersion(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  return new Response(JSON.stringify({ schema_version: 1, version: APP_VERSION }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
