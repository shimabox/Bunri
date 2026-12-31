import type { Env } from "../env";
import { AuthConfigError, loadAuthConfig, type AuthConfig } from "../auth/auth-config";
import { constantTimeEqual, decodeBase64Url, sha256Utf8 } from "../auth/credentials";
import { clearSessionCookie, createSession, sessionCookie, verifySession } from "../auth/session";
import { LOGIN_LANE, verifyPasswordProof } from "../auth/password-proof";
import { errorResponse } from "../http/errors";
import { isSameOrigin } from "../http/origin";
import type { ObjectStore } from "../storage/object-store";

export async function authParams(store: ObjectStore): Promise<Response> {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  return json({ schema_version: 1, kdf: auth.kdf });
}

export async function login(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  const proof = await verifyPasswordProof(request, env, store, auth, LOGIN_LANE);
  if (proof instanceof Response) return proof;
  proof.mac.fill(0);
  try {
    const cookie = await createSession(auth.session_generation, env.SESSION_HMAC_KEY);
    return new Response(null, { status: 204, headers: { "Set-Cookie": sessionCookie(cookie), "Cache-Control": "no-store" } });
  } catch { return errorResponse("AUTH_UNAVAILABLE"); }
}

export async function logout(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  const headers = { "Set-Cookie": clearSessionCookie(), "Cache-Control": "no-store" };
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH", { headers });
  let valid = false;
  try { valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY); } catch { return errorResponse("AUTH_UNAVAILABLE"); }
  return valid ? new Response(null, { status: 204, headers }) : errorResponse("UNAUTHENTICATED", { headers });
}

export async function requireSession(request: Request, env: Env, store: ObjectStore): Promise<AuthConfig | Response> {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  try {
    if (await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY)) return auth;
  } catch { return errorResponse("AUTH_UNAVAILABLE"); }
  return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
}

export async function requireUpload(request: Request, env: Env, store: ObjectStore): Promise<AuthConfig | Response> {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  if (!isSameOrigin(request, false)) return errorResponse("ORIGIN_MISMATCH");
  return await uploadTokenMatches(request, auth) ? auth : errorResponse("UNAUTHENTICATED");
}

export async function uploadTokenMatches(request: Request, auth: AuthConfig): Promise<boolean> {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.get("Authorization") ?? "");
  if (match === null) return false;
  try {
    const actual = await sha256Utf8(match[1]!);
    return constantTimeEqual(actual, decodeBase64Url(auth.upload_token_hash.digest, 32));
  } catch { return false; }
}

async function authOrResponse(store: ObjectStore): Promise<AuthConfig | Response> {
  try { return await loadAuthConfig(store); } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
