import { readAuthState } from "../auth/auth-config";
import { decodeBase64Url, encodeBase64Url } from "../auth/credentials";
import { PASSWORD_RATE_LIMIT_KEY } from "../auth/password-proof";
import { createSession, sessionCookie } from "../auth/session";
import {
  buildAuthConfig,
  clearSetupCookie,
  createSetupAuthorization,
  setupCookie,
  verifySetupAuthorization,
  verifySetupToken,
} from "../auth/setup";
import {
  commitReservedAttempt,
  ensureSetupThrottle,
  readThrottle,
  reserveAttempt,
  retryAfter,
  ThrottleReservationConflict,
} from "../auth/throttle";
import type { Env } from "../env";
import { exactJsonObject, validateJsonRequest } from "../http/bounded-json";
import { errorResponse } from "../http/errors";
import { isSameOrigin } from "../http/origin";
import { AUTH_KEY } from "../protocol/keys";
import { stableJson } from "../protocol/stable-json";
import type { ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";

export async function setupStatus(store: ObjectStore): Promise<Response> {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  return json({ schema_version: 1, state: "required" });
}

export async function authorizeSetup(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");

  try {
    const result = await env.LOGIN_RATE_LIMITER.limit({ key: PASSWORD_RATE_LIMIT_KEY });
    if (!result.success) return errorResponse("RATE_LIMITED", { headers: { "Retry-After": "10" } });
  } catch (error) {
    console.warn("setup token 検証の rate limiter を利用できないため、storage throttle で処理を続行します", error instanceof Error ? error.name : "不明");
  }

  const requestError = validateJsonRequest(request);
  if (requestError !== undefined) return requestError;
  const parsed = await exactJson(request, "setup_token");
  if (parsed instanceof Response) return parsed;
  let token = parsed;
  let throttle;
  try { throttle = await ensureSetupThrottle(store, new Date()); }
  catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  const wait = retryAfter(throttle.state, Date.now());
  if (wait !== undefined) return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });

  const nowMs = Date.now();
  let reservation;
  try { reservation = await reserveAttempt(store, throttle, nowMs); }
  catch (error) {
    token = "";
    if (error instanceof ThrottleReservationConflict) return reservationConflictResponse(store);
    return errorResponse("STORAGE_UNAVAILABLE");
  }

  let valid = false;
  try {
    valid = await verifySetupToken(token, env.SETUP_TOKEN_HASH);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  } finally {
    token = "";
  }
  try { await commitReservedAttempt(store, valid, reservation); }
  catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  if (!valid) return errorResponse("INVALID_CREDENTIALS");

  try {
    const authorization = await createSetupAuthorization(env.SESSION_HMAC_KEY);
    return json({ schema_version: 1, kdf: authorization.kdf }, { "Set-Cookie": setupCookie(authorization.cookie) });
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  }
}

async function reservationConflictResponse(store: ObjectStore): Promise<Response> {
  let wait = 1;
  try { wait = retryAfter((await readThrottle(store)).state, Date.now()) ?? 1; } catch { /* Reservation conflicts remain throttled. */ }
  return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
}

export async function completeSetup(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH", { headers: { "Set-Cookie": clearSetupCookie() } });
  const requestError = validateJsonRequest(request);
  if (requestError !== undefined) return requestError;

  let kdf;
  try { kdf = await verifySetupAuthorization(request.headers.get("Cookie"), env.SESSION_HMAC_KEY); }
  catch { return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } }); }
  if (kdf === undefined) return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSetupCookie() } });

  const parsed = await exactJson(request, "derived_key");
  if (parsed instanceof Response) return parsed;
  let derivedKey: Uint8Array | undefined;
  try {
    derivedKey = decodeBase64Url(parsed, 32);
    decodeBase64Url(env.PASSWORD_PEPPER, 32);
    decodeBase64Url(env.SESSION_HMAC_KEY, 32);
  } catch {
    derivedKey?.fill(0);
    return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  }

  const uploadToken = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  let auth;
  let session;
  try {
    auth = await buildAuthConfig(derivedKey, kdf, env.PASSWORD_PEPPER, uploadToken);
    session = await createSession(auth.session_generation, env.SESSION_HMAC_KEY);
  }
  catch { return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } }); }
  finally { derivedKey.fill(0); }

  let result;
  try {
    result = await store.put(AUTH_KEY, stableJson(auth), {
      contentType: "application/json; charset=utf-8",
      onlyIf: { doesNotExist: true },
    });
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  }
  if (isPreconditionFailure(result)) return completedResponse();

  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  headers.append("Set-Cookie", sessionCookie(session));
  headers.append("Set-Cookie", clearSetupCookie());
  return new Response(JSON.stringify({ schema_version: 1, upload_token: uploadToken }), { headers });
}

async function setupAvailable(store: ObjectStore): Promise<true | Response> {
  const auth = await readAuthState(store);
  if (auth.state === "absent") return true;
  if (auth.state === "complete") return completedResponse();
  return errorResponse(auth.state === "storage-error" ? "STORAGE_UNAVAILABLE" : "AUTH_UNAVAILABLE");
}

function completedResponse(): Response {
  return errorResponse("NOT_FOUND", { headers: { "Set-Cookie": clearSetupCookie() } });
}

async function exactJson(request: Request, key: "setup_token" | "derived_key"): Promise<string | Response> {
  const body = await exactJsonObject(request);
  if (body instanceof Response) return body;
  const value = body[key];
  return Object.keys(body).length === 1 && typeof value === "string" ? value : errorResponse("BAD_REQUEST");
}

function json(value: unknown, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
