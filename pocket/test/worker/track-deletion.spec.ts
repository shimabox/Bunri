import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import panSplitManifest from "../../fixtures/protocol-v1/valid/manifest-v1-pan-split.json";
import { stableJson } from "../../src/protocol/stable-json";
import { AUTH_KEY, LIBRARY_KEY } from "../../src/protocol/keys";
import { deleteTrack } from "../../src/routes/track-deletion";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, fixtureEnv as workerEnv, seedAuth, uploadToken } from "../helpers/worker-fixture";

const songId = "0123456789ab";
const otherSongId = "abcdef012345";
const fixtureEnv = { ...workerEnv, LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) } };
const audio = new TextEncoder().encode("BUNRI POCKET TEST AUDIO\n");
const audioDigest = "01316c8ec960ebe91747508e865d42eef794073d8d6c17eeb87d6f495bcb760b";

describe("track deletion", () => {
  beforeEach(async () => { await seedAuth(); });

  it("requires the upload Bearer token, permits a missing Origin, and rejects cross-origin requests", async () => {
    const cases: Array<[Partial<{ origin: string; token: string | null }>, number]> = [
      [{ token: null }, 401],
      [{ token: "invalid-token" }, 401],
      [{ origin: "https://evil.test" }, 403],
    ];
    for (const [overrides, status] of cases) {
      const store = await seededStore();
      const response = await deleteTrack(await deletionRequest(overrides), fixtureEnv, store, songId);
      expect(response.status).toBe(status);
      expect(store.entries.has(`tracks/${songId}/manifest.json`)).toBe(true);
    }
    const store = await seededStore();
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
  });

  it("rejects a non-canonical song ID before changing storage", async () => {
    const store = await seededStore();
    const before = snapshot(store);
    const response = await deleteTrack(await deletionRequest(), fixtureEnv, store, "../bad");
    expect(response.status).toBe(400);
    expect(snapshot(store)).toEqual(before);
    expect(store.lists).toEqual([]);
  });

  it("removes only the selected song while preserving order and unknown fields", async () => {
    const store = await seededStore({
      schema_version: "1.7",
      updated_at: "2026-01-01T00:00:00Z",
      extension: { retained: true },
      songs: [song(otherSongId, "先頭"), song(songId, "削除"), song("111111111111", "末尾")],
    });
    const response = await deleteTrack(await deletionRequest(), fixtureEnv, store, songId);
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("");
    const library = JSON.parse(store.text(LIBRARY_KEY)!);
    expect(library.schema_version).toBe("1.7");
    expect(library.extension).toEqual({ retained: true });
    expect(library.songs.map((value: { song_id: string }) => value.song_id)).toEqual([otherSongId, "111111111111"]);
    expect(library.updated_at).not.toBe("2026-01-01T00:00:00Z");
  });

  it("re-reads the latest library after a raw ETag conflict", async () => {
    const store = await seededStore();
    store.conflicts = 1;
    store.conflictKey = LIBRARY_KEY;
    store.onConflict = async () => {
      const latest = library([song(otherSongId, "並行追加"), song(songId, "削除")]);
      await store.put(LIBRARY_KEY, stableJson(latest));
    };
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(JSON.parse(store.text(LIBRARY_KEY)!).songs.map((value: { song_id: string }) => value.song_id)).toEqual([otherSongId]);
    expect(store.puts.filter((put) => put.key === LIBRARY_KEY).at(-1)?.condition).toHaveProperty("etagMatches");
  });

  it("does not begin cleanup when all eight library CAS attempts conflict", async () => {
    const store = await seededStore();
    store.conflicts = 8;
    store.conflictKey = LIBRARY_KEY;
    const response = await deleteTrack(await deletionRequest(), fixtureEnv, store, songId);
    expect(response.status).toBe(503);
    expect(store.lists).toEqual([]);
    expect(store.entries.has(`tracks/${songId}/guitar.mp3`)).toBe(true);
  });

  it("restarts from the first page, deletes media and stray objects before the manifest, and stays inside the prefix", async () => {
    const store = await seededStore();
    store.pageSize = 2;
    for (let index = 0; index < 5; index += 1) await store.put(`tracks/${songId}/stray-${index}.bin`, "stray");
    await store.put(`tracks/${otherSongId}/keep.mp3`, "keep");
    await store.put("_system/keep.json", "keep");
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(store.lists.length).toBeGreaterThanOrEqual(5);
    expect(store.lists.every((list) => list.cursor === undefined)).toBe(true);
    expect(store.deletes.slice(0, -1).every((keys) => keys.length <= store.pageSize)).toBe(true);
    const deleteOperations = store.operations.filter((operation) => operation.type === "delete");
    expect(deleteOperations.at(-1)).toEqual({ type: "delete", keys: [`tracks/${songId}/manifest.json`] });
    expect(store.entries.has(`tracks/${otherSongId}/keep.mp3`)).toBe(true);
    expect(store.entries.has("_system/keep.json")).toBe(true);
    expect([...store.entries.keys()].some((key) => key.startsWith(`tracks/${songId}/`))).toBe(false);
  });

  it("processes multiple pages as bounded delete batches", async () => {
    const store = await seededStore();
    for (let index = 0; index < 1000; index += 1) await store.put(`tracks/${songId}/stray-${String(index).padStart(4, "0")}`, "x");
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(store.deletes.map((keys) => keys.length)).toEqual([999, 2, 1]);
    expect(store.lists.every((list) => list.cursor === undefined)).toBe(true);
  });

  it("keeps the manifest until last when it occupies a page before other objects", async () => {
    const store = await seededStore();
    store.pageSize = 1;
    await store.put(`tracks/${songId}/z-stray.bin`, "stray");
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(store.lists.some((list) => list.cursor !== undefined)).toBe(true);
    expect(store.deletes.at(-1)).toEqual([`tracks/${songId}/manifest.json`]);
  });

  it.each(["manifest", "media"] as const)("cleans a %s-only remnant", async (remaining) => {
    const store = await seededStore(library([]));
    store.entries.delete(`tracks/${songId}/${remaining === "manifest" ? "guitar.mp3" : "manifest.json"}`);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect([...store.entries.keys()].some((key) => key.startsWith(`tracks/${songId}/`))).toBe(false);
  });

  it.each([
    ["initial list", (store: MemoryObjectStore) => store.listFailures.add(1)],
    ["media delete", (store: MemoryObjectStore) => store.deleteFailures.add(1)],
    ["manifest delete", (store: MemoryObjectStore) => store.deleteFailures.add(2)],
    ["final empty check", (store: MemoryObjectStore) => store.listFailures.add(3)],
  ] as const)("returns 503 when %s fails", async (_label, inject) => {
    const store = await seededStore();
    inject(store);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(503);
  });

  it("converges when retried after a partially successful delete", async () => {
    const store = await seededStore();
    store.partialDeleteFailures.set(1, 1);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(503);
    store.partialDeleteFailures.clear();
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect([...store.entries.keys()].filter((key) => key.startsWith(`tracks/${songId}/`))).toEqual([]);
  });

  it.each(["missing-song", "missing-library"] as const)("cleans remnants and treats %s as idempotent", async (state) => {
    const store = await seededStore(state === "missing-song" ? library([]) : undefined);
    if (state === "missing-library") store.entries.delete(LIBRARY_KEY);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect([...store.entries.keys()].some((key) => key.startsWith(`tracks/${songId}/`))).toBe(false);
  });

  it("returns 204 when both the song and prefix are absent", async () => {
    const store = await seededStore(library([]));
    for (const key of [...store.entries.keys()]) if (key.startsWith(`tracks/${songId}/`)) store.entries.delete(key);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(store.deletes).toEqual([]);
  });

  it.each([
    ["invalid", "{", 422],
    ["unsupported", stableJson({ ...library([]), schema_version: "2.0" }), 409],
  ] as const)("does not clean the prefix for an %s library", async (_label, document, status) => {
    const store = await seededStore();
    await store.put(LIBRARY_KEY, document);
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(status);
    expect(store.lists).toEqual([]);
    expect(store.entries.has(`tracks/${songId}/manifest.json`)).toBe(true);
  });

  it("detects an object arriving during the final empty check", async () => {
    const store = await seededStore();
    store.onCleanup = async ({ type, call }) => {
      if (type === "list" && call === 3) await store.put(`tracks/${songId}/late.mp3`, "late");
    };
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(503);
  });

  it("fails closed after bounded cleanup iterations while uploads continue", async () => {
    const store = await seededStore();
    store.onCleanup = async ({ type, call }) => {
      if (type === "delete") await store.put(`tracks/${songId}/late-${String(call).padStart(4, "0")}.mp3`, "late");
    };
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(503);
    expect(store.deletes).toHaveLength(1000);
    expect(store.entries.has(`tracks/${songId}/manifest.json`)).toBe(true);
  });

  it("documents the undefined concurrent re-sync outcome and converges on a second delete", async () => {
    const store = await seededStore();
    let restored = false;
    store.onCleanup = async ({ type, call }) => {
      if (type !== "list" || call !== 1 || restored) return;
      restored = true;
      await store.put(`tracks/${songId}/guitar.mp3`, "restored media");
      await store.put(`tracks/${songId}/manifest.json`, "restored manifest");
      const latest = await store.get(LIBRARY_KEY);
      if (latest === null || "preconditionFailed" in latest) throw new Error("missing latest library");
      const restoredLibrary = library([song(otherSongId, "維持"), song(songId, "再同期")]);
      const result = await store.put(LIBRARY_KEY, stableJson(restoredLibrary), { onlyIf: { etagMatches: latest.etag } });
      if ("preconditionFailed" in result) throw new Error("fresh re-sync CAS failed");
    };

    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(JSON.parse(store.text(LIBRARY_KEY)!).songs.some((value: { song_id: string }) => value.song_id === songId)).toBe(true);
    expect([...store.entries.keys()].some((key) => key.startsWith(`tracks/${songId}/`))).toBe(false);

    store.onCleanup = undefined;
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    expect(JSON.parse(store.text(LIBRARY_KEY)!).songs.some((value: { song_id: string }) => value.song_id === songId)).toBe(false);
    expect([...store.entries.keys()].some((key) => key.startsWith(`tracks/${songId}/`))).toBe(false);
  });

  it("rejects a stale sync after deletion and permits a fresh sync to restore the song", async () => {
    const store = await seededStore();
    const stale = await store.get(LIBRARY_KEY);
    if (stale === null || "preconditionFailed" in stale) throw new Error("missing fixture library");
    expect((await deleteTrack(await deletionRequest(), fixtureEnv, store, songId)).status).toBe(204);
    const stalePut = await store.put(LIBRARY_KEY, stableJson(library([song(songId, "古い同期")])), { onlyIf: { etagMatches: stale.etag } });
    expect(stalePut).toEqual({ preconditionFailed: true });
    const latest = await store.get(LIBRARY_KEY);
    if (latest === null || "preconditionFailed" in latest) throw new Error("missing latest library");
    const freshPut = await store.put(LIBRARY_KEY, stableJson(library([song(songId, "再同期")])), { onlyIf: { etagMatches: latest.etag } });
    expect(freshPut).not.toEqual({ preconditionFailed: true });
    expect(JSON.parse(store.text(LIBRARY_KEY)!).songs[0].song_id).toBe(songId);
  });

  it("deletes the original, target, backing, left, and right media with the manifest through the Worker", async () => {
    const bucket = workerEnv.POCKET_BUCKET;
    const prefix = `tracks/${songId}/`;
    for (const object of (await bucket.list({ prefix })).objects) await bucket.delete(object.key);
    const assets = ["original.mp3", "guitar.mp3", "guitar.backing.mp3", "guitar.left.mp3", "guitar.right.mp3"];
    for (const asset of assets) {
      const uploaded = await SELF.fetch(`https://example.test/api/v1/upload/media/${songId}/${asset}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${uploadToken}`,
          "Content-Type": "audio/mpeg",
          "Content-Length": String(audio.length),
          "X-Bunri-Content-SHA256": audioDigest,
        },
        body: audio,
      });
      expect(uploaded.status).toBe(201);
    }
    const manifestBody = JSON.stringify({ ...panSplitManifest, instruments: [panSplitManifest.instruments[0]] });
    const manifestPut = await SELF.fetch(`https://example.test/api/v1/upload/manifest/${songId}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        "Content-Type": "application/json",
        "Content-Length": String(new TextEncoder().encode(manifestBody).length),
        "If-None-Match": "*",
      },
      body: manifestBody,
    });
    expect(manifestPut.status).toBe(201);
    await bucket.put(LIBRARY_KEY, stableJson(library([song(songId, "削除"), song(otherSongId, "維持")])));
    expect((await bucket.list({ prefix })).objects.map((object) => object.key).sort()).toEqual(
      [...assets.map((asset) => `${prefix}${asset}`), `${prefix}manifest.json`].sort(),
    );

    const response = await SELF.fetch(`https://example.test/api/v1/tracks/${songId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${uploadToken}` },
    });
    expect(response.status).toBe(204);
    expect((await bucket.list({ prefix })).objects).toEqual([]);
    const remaining = JSON.parse(await (await bucket.get(LIBRARY_KEY))!.text());
    expect(remaining.songs.map((value: { song_id: string }) => value.song_id)).toEqual([otherSongId]);
  });

  it("advertises DELETE for the track resource", async () => {
    const response = await SELF.fetch(`https://example.test/api/v1/tracks/${songId}`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("DELETE");
  });
});

async function seededStore(document: unknown = library([song(songId, "削除"), song(otherSongId, "維持")])): Promise<MemoryObjectStore> {
  const store = new MemoryObjectStore();
  await store.put(AUTH_KEY, stableJson(authObject));
  if (document !== undefined) await store.put(LIBRARY_KEY, stableJson(document));
  await store.put(`tracks/${songId}/guitar.mp3`, "media");
  await store.put(`tracks/${songId}/manifest.json`, "manifest");
  return store;
}

async function deletionRequest(overrides: Partial<{ origin: string; token: string | null }> = {}): Promise<Request> {
  const headers = new Headers();
  const token = overrides.token === undefined ? uploadToken : overrides.token;
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (overrides.origin !== undefined) headers.set("Origin", overrides.origin);
  return new Request(`https://example.test/api/v1/tracks/${songId}`, {
    method: "DELETE",
    headers,
  });
}

function library(songs: unknown[]) {
  return { schema_version: "1.0", updated_at: "2026-01-01T00:00:00Z", songs };
}

function song(id: string, title: string) {
  return {
    song_id: id,
    title,
    manifest: `tracks/${id}/manifest.json`,
    has_original: false,
    instruments: [{ target: "guitar", label: "ギター", nested_extension: true }],
    updated_at: "2026-01-01T00:00:00Z",
    song_extension: { retained: true },
  };
}

function snapshot(store: MemoryObjectStore): Record<string, string | undefined> {
  return Object.fromEntries([...store.entries.keys()].sort().map((key) => [key, store.text(key)]));
}
