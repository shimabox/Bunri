import { stableJson } from "../protocol/stable-json";
import { THROTTLE_KEY } from "../protocol/keys";
import type { ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";

export interface ThrottleState { version: number; failures: number; not_before: string | null; updated_at: string }
// A null ETag marks a state that is not stored yet; reserving the attempt creates it.
export interface ThrottleSnapshot { state: ThrottleState; etag: string | null }
export interface ReservedAttempt { key: string; state: ThrottleState; etag: string; nowMs: number }

export class ThrottleError extends Error {}
export class ThrottleReservationConflict extends Error {}
export class ThrottleCommitConflict extends Error {}

export function backoffSeconds(failures: number): number {
  return Math.min(60, 2 ** Math.max(0, failures - 1));
}

export async function readThrottle(store: ObjectStore, key = THROTTLE_KEY): Promise<{ state: ThrottleState; etag: string }> {
  const stored = await readStoredThrottle(store, key);
  if (stored === null) throw new ThrottleError();
  return stored;
}

// Only a missing object counts as the initial state. A failed read or an invalid state still fails closed.
export async function readThrottleOrInitial(store: ObjectStore, key: string, now: Date): Promise<ThrottleSnapshot> {
  return await readStoredThrottle(store, key) ?? { state: initialThrottle(now.toISOString()), etag: null };
}

async function readStoredThrottle(store: ObjectStore, key: string): Promise<{ state: ThrottleState; etag: string } | null> {
  let result;
  try { result = await store.get(key); } catch { throw new ThrottleError(); }
  if (result === null) return null;
  if (isPreconditionFailure(result)) throw new ThrottleError();
  try {
    const state = JSON.parse(await new Response(result.body).text()) as unknown;
    if (!validThrottle(state)) throw new Error();
    return { state, etag: result.etag };
  } catch { throw new ThrottleError(); }
}

export async function ensureSetupThrottle(store: ObjectStore, now: Date): Promise<{ state: ThrottleState; etag: string }> {
  let existing;
  try { existing = await store.get(THROTTLE_KEY); } catch { throw new ThrottleError(); }
  if (isPreconditionFailure(existing)) throw new ThrottleError();
  if (existing === null) {
    try {
      await store.put(THROTTLE_KEY, stableJson(initialThrottle(now.toISOString())), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { doesNotExist: true },
      });
    } catch { throw new ThrottleError(); }
  }
  return readThrottle(store);
}

export function retryAfter(state: ThrottleState, nowMs: number): number | undefined {
  if (state.not_before === null) return undefined;
  const remaining = Date.parse(state.not_before) - nowMs;
  return remaining > 0 ? Math.max(1, Math.ceil(remaining / 1000)) : undefined;
}

export async function reserveAttempt(
  store: ObjectStore,
  current: ThrottleSnapshot,
  nowMs: number,
  key = THROTTLE_KEY,
): Promise<ReservedAttempt> {
  const failures = effectiveFailures(current.state, nowMs);
  const state: ThrottleState = {
    version: current.state.version,
    failures,
    not_before: new Date(nowMs + backoffSeconds(failures + 1) * 1000).toISOString(),
    updated_at: nextUpdatedAt(current.state, nowMs),
  };
  let result;
  try {
    result = await store.put(key, stableJson(state), {
      contentType: "application/json; charset=utf-8",
      onlyIf: current.etag === null ? { doesNotExist: true } : { etagMatches: current.etag },
    });
  } catch { throw new ThrottleError(); }
  if (isPreconditionFailure(result)) throw new ThrottleReservationConflict();
  return { key, state, etag: result.etag, nowMs };
}

export async function commitReservedAttempt(store: ObjectStore, success: boolean, reservation: ReservedAttempt): Promise<void> {
  const desired: ThrottleState = {
    version: reservation.state.version,
    failures: success ? 0 : reservation.state.failures + 1,
    not_before: success ? null : reservation.state.not_before,
    updated_at: nextUpdatedAt(reservation.state, Date.now()),
  };
  let result;
  try {
    result = await store.put(reservation.key, stableJson(desired), {
      contentType: "application/json; charset=utf-8",
      onlyIf: { etagMatches: reservation.etag },
    });
  } catch { throw new ThrottleError(); }
  if (isPreconditionFailure(result)) throw new ThrottleCommitConflict();
}

function effectiveFailures(state: ThrottleState, nowMs: number): number {
  return nowMs - Date.parse(state.updated_at) >= 15 * 60 * 1000 ? 0 : state.failures;
}

function nextUpdatedAt(previous: ThrottleState, nowMs: number): string {
  return new Date(Math.max(nowMs, Date.parse(previous.updated_at) + 1)).toISOString();
}

export function initialThrottle(updatedAt: string): ThrottleState {
  return { failures: 0, not_before: null, updated_at: updatedAt, version: 1 };
}

export function validThrottle(value: unknown): value is ThrottleState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Partial<ThrottleState>;
  return Number.isInteger(state.version) && state.version! > 0 && Number.isInteger(state.failures) && state.failures! >= 0 &&
    (state.not_before === null || (typeof state.not_before === "string" && utcTimestamp(state.not_before))) &&
    typeof state.updated_at === "string" && utcTimestamp(state.updated_at);
}

function utcTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && !Number.isNaN(Date.parse(value));
}
