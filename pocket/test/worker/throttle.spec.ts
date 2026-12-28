import { describe, expect, it } from "vitest";
import {
  backoffSeconds,
  commitReservedAttempt,
  ensureSetupThrottle,
  initialThrottle,
  readThrottle,
  reserveAttempt,
  retryAfter,
  ThrottleCommitConflict,
  ThrottleError,
  ThrottleReservationConflict,
  validThrottle,
} from "../../src/auth/throttle";
import { stableJson } from "../../src/protocol/stable-json";
import { THROTTLE_KEY } from "../../src/protocol/keys";
import { isPreconditionFailure } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";

async function storeWithThrottle(): Promise<MemoryObjectStore> {
  const store = new MemoryObjectStore();
  await store.put(THROTTLE_KEY, stableJson(initialThrottle("2026-08-29T00:00:00.000Z")));
  return store;
}

describe("login throttle CAS", () => {
  it("uses the fixed exponential backoff", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(backoffSeconds)).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  });

  it("reports a rounded-up wait without modifying state", () => {
    expect(retryAfter({ version: 1, failures: 1, not_before: "2026-08-29T00:00:01.001Z", updated_at: "2026-08-29T00:00:00.000Z" }, Date.parse("2026-08-29T00:00:00.500Z"))).toBe(1);
  });

  it("requires UTC timestamps in persisted state", () => {
    expect(validThrottle(initialThrottle("2026-08-29T00:00:00.000Z"))).toBe(true);
    expect(validThrottle({ ...initialThrottle("2026-08-29T00:00:00.000Z"), updated_at: "2026-08-29T09:00:00+09:00" })).toBe(false);
  });

  it("allows only one reservation for the same throttle ETag", async () => {
    const store = await storeWithThrottle();
    const current = await readThrottle(store);
    const before = store.puts.length;
    const results = await Promise.allSettled(Array.from(
      { length: 6 },
      () => reserveAttempt(store, current, Date.parse("2026-08-29T00:01:00.000Z")),
    ));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected).toHaveLength(5);
    expect(rejected.every((result) => result.reason instanceof ThrottleReservationConflict)).toBe(true);
    expect(store.puts).toHaveLength(before + 6);
    expect((await readThrottle(store)).state).toMatchObject({
      failures: 0,
      not_before: "2026-08-29T00:01:01.000Z",
      updated_at: "2026-08-29T00:01:00.000Z",
    });
  });

  it("applies the stale reset when reserving and preserves the reserved backoff on failure", async () => {
    const store = new MemoryObjectStore();
    await store.put(THROTTLE_KEY, stableJson({
      version: 1,
      failures: 7,
      not_before: "2026-08-29T00:00:59.000Z",
      updated_at: "2026-08-28T23:45:00.000Z",
    }));
    const now = Date.parse("2026-08-29T00:01:00.000Z");
    const reservation = await reserveAttempt(store, await readThrottle(store), now);
    expect(reservation.state).toMatchObject({ failures: 0, not_before: "2026-08-29T00:01:01.000Z" });
    await commitReservedAttempt(store, false, reservation);
    expect((await readThrottle(store)).state).toMatchObject({ failures: 1, not_before: reservation.state.not_before });
  });

  it("does not restore a prior ETag after a same-millisecond reservation and success reset", async () => {
    const now = Date.parse("2026-08-29T00:01:00.000Z");
    const store = new MemoryObjectStore();
    await store.put(THROTTLE_KEY, stableJson(initialThrottle(new Date(now).toISOString())));
    const before = await readThrottle(store);
    const reservation = await reserveAttempt(store, before, now);
    await commitReservedAttempt(store, true, reservation);

    const staleWrite = await store.put(THROTTLE_KEY, stableJson(initialThrottle(new Date(now).toISOString())), {
      onlyIf: { etagMatches: before.etag },
    });
    expect(isPreconditionFailure(staleWrite)).toBe(true);
    expect(Date.parse((await readThrottle(store)).state.updated_at)).toBeGreaterThan(Date.parse(reservation.state.updated_at));
  });

  it("strictly increases updated_at for reservations and failure and success commits", async () => {
    const store = await storeWithThrottle();
    const initial = await readThrottle(store);
    const firstReservation = await reserveAttempt(store, initial, Date.parse(initial.state.updated_at));
    await commitReservedAttempt(store, false, firstReservation);
    const failed = await readThrottle(store);
    const secondReservation = await reserveAttempt(store, failed, Date.parse(firstReservation.state.not_before!) + 1);
    await commitReservedAttempt(store, true, secondReservation);
    const succeeded = await readThrottle(store);

    const timestamps = [
      initial.state.updated_at,
      firstReservation.state.updated_at,
      failed.state.updated_at,
      secondReservation.state.updated_at,
      succeeded.state.updated_at,
    ].map(Date.parse);
    expect(timestamps.every((value, index) => index === 0 || value > timestamps[index - 1]!)).toBe(true);
    expect(failed.state).toMatchObject({ failures: 1, not_before: firstReservation.state.not_before });
    expect(succeeded.state).toMatchObject({ failures: 0, not_before: null });
  });

  it("fails closed for missing state and reports a commit conflict without retrying", async () => {
    await expect(readThrottle(new MemoryObjectStore())).rejects.toBeInstanceOf(ThrottleError);
    const store = await storeWithThrottle();
    const reservation = await reserveAttempt(store, await readThrottle(store), Date.parse("2026-08-29T00:01:00.000Z"));
    store.conflicts = 1;
    const before = store.puts.length;
    await expect(commitReservedAttempt(store, false, reservation)).rejects.toBeInstanceOf(ThrottleCommitConflict);
    expect(store.puts).toHaveLength(before + 1);
  });

  it("creates a missing setup throttle conditionally and rereads the canonical object", async () => {
    const store = new MemoryObjectStore();
    const throttle = await ensureSetupThrottle(store, new Date("2026-08-29T00:00:00.000Z"));
    expect(throttle.state).toEqual(initialThrottle("2026-08-29T00:00:00.000Z"));
    expect(store.puts).toHaveLength(1);
    expect(store.puts[0]?.condition).toEqual({ doesNotExist: true });
  });

  it("uses a concurrently-created setup throttle and preserves the retry bound", async () => {
    const store = new MemoryObjectStore();
    store.conflicts = 1;
    store.conflictKey = THROTTLE_KEY;
    store.onConflict = async () => {
      store.conflicts = 0;
      await store.put(THROTTLE_KEY, stableJson(initialThrottle("2026-08-29T00:00:01.000Z")), { onlyIf: { doesNotExist: true } });
    };
    const throttle = await ensureSetupThrottle(store, new Date("2026-08-29T00:00:00.000Z"));
    expect(throttle.state.updated_at).toBe("2026-08-29T00:00:01.000Z");
  });
});
