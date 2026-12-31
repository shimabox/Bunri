import type { Env } from "../env";
import { errorResponse } from "../http/errors";
import { REAUTH_THROTTLE_KEY, THROTTLE_KEY } from "../protocol/keys";
import type { ObjectStore } from "../storage/object-store";
import type { AuthConfig } from "./auth-config";
import { constantTimeEqual, decodeBase64Url, hmacSha256 } from "./credentials";
import {
  commitReservedAttempt,
  readThrottle,
  readThrottleOrInitial,
  reserveAttempt,
  retryAfter,
  ThrottleReservationConflict,
  type ThrottleSnapshot,
} from "./throttle";

export const PASSWORD_PROOF_BODY_LIMIT = 4096;
export const PASSWORD_RATE_LIMIT_KEY = "api-v1-session";

// Attempts are counted per lane, so failures from callers without a session cannot hold back a signed-in owner.
export interface PasswordProofLane {
  rateLimitKey: string;
  throttleKey: string;
  // Whether the first reservation may create a missing throttle. Without it, a missing throttle fails closed.
  createsThrottle: boolean;
}

export const LOGIN_LANE: PasswordProofLane = {
  rateLimitKey: PASSWORD_RATE_LIMIT_KEY,
  throttleKey: THROTTLE_KEY,
  createsThrottle: false,
};

// Use this lane only after the same-origin check and requireSession have passed: an unauthenticated request
// must not read, write, or create its throttle, nor spend its rate limit.
export const REAUTH_LANE: PasswordProofLane = {
  rateLimitKey: "api-v1-reauth",
  throttleKey: REAUTH_THROTTLE_KEY,
  createsThrottle: true,
};

export interface PasswordProofPreconditions { lane: PasswordProofLane; throttle: ThrottleSnapshot }

// A successful result carries the MAC of the derived key; the caller zeroes it after use.
export async function verifyPasswordProof(
  request: Request,
  env: Env,
  store: ObjectStore,
  auth: AuthConfig,
  lane: PasswordProofLane,
): Promise<{ mac: Uint8Array } | Response> {
  const preconditions = await checkPasswordProofPreconditions(request, env, store, lane);
  if (preconditions instanceof Response) return preconditions;

  let derived: Uint8Array;
  try {
    const bytes = await readBoundedJson(request.body, PASSWORD_PROOF_BODY_LIMIT);
    if (bytes === null) return errorResponse("PAYLOAD_TOO_LARGE");
    const body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!record(body) || Object.keys(body).length !== 1 || typeof body.derived_key !== "string") return errorResponse("BAD_REQUEST");
    derived = decodeBase64Url(body.derived_key, 32);
  } catch {
    return errorResponse("BAD_REQUEST");
  }

  // Awaited here, so the key is zeroed only after the proof has used it.
  try { return await concludePasswordProof(env, store, auth, derived, preconditions); }
  finally { derived.fill(0); }
}

// Everything that is decided before the body is read: the rate limiter, the JSON headers, and the throttle wait.
export async function checkPasswordProofPreconditions(
  request: Request,
  env: Env,
  store: ObjectStore,
  lane: PasswordProofLane,
): Promise<PasswordProofPreconditions | Response> {
  try {
    const result = await env.LOGIN_RATE_LIMITER.limit({ key: lane.rateLimitKey });
    if (!result.success) return errorResponse("RATE_LIMITED", { headers: { "Retry-After": "10" } });
  } catch (error) {
    console.warn("password 検証の rate limiter を利用できないため、storage throttle で処理を続行します", error instanceof Error ? error.name : "不明");
  }
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("Content-Length");
  if (declared === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(declared) || Number(declared) <= 0 || !Number.isSafeInteger(Number(declared))) return errorResponse("BAD_REQUEST");
  if (Number(declared) > PASSWORD_PROOF_BODY_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");

  let throttle: ThrottleSnapshot;
  try {
    throttle = lane.createsThrottle
      ? await readThrottleOrInitial(store, lane.throttleKey, new Date())
      : await readThrottle(store, lane.throttleKey);
  } catch { return errorResponse("STORAGE_UNAVAILABLE"); }
  const wait = retryAfter(throttle.state, Date.now());
  if (wait !== undefined) return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
  return { lane, throttle };
}

// Reserves the attempt, compares the derived key with the stored MAC, and commits the outcome once.
// The caller zeroes the derived key. A successful result carries its MAC, which the caller also zeroes after use.
export async function concludePasswordProof(
  env: Env,
  store: ObjectStore,
  auth: AuthConfig,
  derived: Uint8Array,
  { lane, throttle }: PasswordProofPreconditions,
): Promise<{ mac: Uint8Array } | Response> {
  const nowMs = Date.now();
  let reservation;
  try { reservation = await reserveAttempt(store, throttle, nowMs, lane.throttleKey); }
  catch (error) {
    if (error instanceof ThrottleReservationConflict) return reservationConflictResponse(store, lane);
    return errorResponse("STORAGE_UNAVAILABLE");
  }

  let mac: Uint8Array | undefined;
  let valid = false;
  try {
    mac = await hmacSha256(decodeBase64Url(env.PASSWORD_PEPPER), derived);
    valid = constantTimeEqual(mac, decodeBase64Url(auth.password_mac.digest, 32));
  } catch {
    mac?.fill(0);
    return errorResponse("AUTH_UNAVAILABLE");
  }
  try { await commitReservedAttempt(store, valid, reservation); }
  catch {
    mac.fill(0);
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  if (valid) return { mac };
  mac.fill(0);
  return errorResponse("INVALID_CREDENTIALS");
}

async function reservationConflictResponse(store: ObjectStore, lane: PasswordProofLane): Promise<Response> {
  let wait = 1;
  try { wait = retryAfter((await readThrottle(store, lane.throttleKey)).state, Date.now()) ?? 1; } catch { /* Reservation conflicts remain throttled. */ }
  return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
}

export async function readBoundedJson(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit + 1 - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch { /* The size result remains authoritative. */ }
        return null;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
