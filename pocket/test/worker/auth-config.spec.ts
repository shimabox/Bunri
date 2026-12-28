import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { R2ObjectStore } from "../../src/storage/r2-object-store";
import { AUTH_KEY } from "../../src/protocol/keys";
import { loadAuthConfig, loadAuthConfigSnapshot, readAuthState, updateAuthConfig, validAuthConfig } from "../../src/auth/auth-config";
import { authObject, fixtureEnv, seedAuth } from "../helpers/worker-fixture";
import { stableJson } from "../../src/protocol/stable-json";
import { MemoryObjectStore } from "../helpers/memory-object-store";

describe("auth configuration", () => {
  beforeEach(seedAuth);

  it("loads a completed, strictly validated object", async () => {
    const auth = await loadAuthConfig(new R2ObjectStore(fixtureEnv.POCKET_BUCKET));
    expect(auth.session_generation).toBe(1);
  });

  it("fails closed for missing, corrupt, and incomplete objects", async () => {
    const bucket = (env as unknown as { POCKET_BUCKET: R2Bucket }).POCKET_BUCKET;
    await bucket.delete(AUTH_KEY);
    await expect(loadAuthConfig(new R2ObjectStore(bucket))).rejects.toMatchObject({ kind: "AUTH_UNAVAILABLE" });
    await bucket.put(AUTH_KEY, "not json");
    await expect(loadAuthConfig(new R2ObjectStore(bucket))).rejects.toMatchObject({ kind: "AUTH_UNAVAILABLE" });
    await bucket.put(AUTH_KEY, stableJson({ ...authObject, setup_complete: false }));
    await expect(loadAuthConfig(new R2ObjectStore(bucket))).rejects.toMatchObject({ kind: "AUTH_UNAVAILABLE" });
  });

  it("classifies absence, completion, invalid data, and storage failure separately", async () => {
    const store = new MemoryObjectStore();
    expect(await readAuthState(store)).toEqual({ state: "absent" });
    await store.put(AUTH_KEY, stableJson(authObject));
    expect(await readAuthState(store)).toMatchObject({ state: "complete", auth: authObject });
    await store.put(AUTH_KEY, "not-json");
    expect(await readAuthState(store)).toEqual({ state: "invalid" });
    const failing = new MemoryObjectStore();
    failing.get = async () => { throw new Error("injected failure"); };
    expect(await readAuthState(failing)).toEqual({ state: "storage-error" });
  });

  it("returns the raw ETag and conditionally updates while preserving unknown fields", async () => {
    const store = new MemoryObjectStore();
    await store.put(AUTH_KEY, stableJson({ ...authObject, future: { enabled: true } }));
    const snapshot = await loadAuthConfigSnapshot(store);
    expect(snapshot.etag).toMatch(/^[0-9a-f]{32}$/);
    await updateAuthConfig(store, (auth) => ({ action: "put", auth: { ...auth, session_generation: 2 }, value: undefined }));
    expect(store.puts.at(-1)?.condition).toEqual({ etagMatches: snapshot.etag });
    expect(JSON.parse(store.text(AUTH_KEY)!)).toMatchObject({ session_generation: 2, future: { enabled: true }, upload_token_hash: authObject.upload_token_hash });
  });

  it("reloads after conflicts and stops after eight conditional attempts", async () => {
    const store = new MemoryObjectStore();
    await store.put(AUTH_KEY, stableJson(authObject));
    store.conflictKey = AUTH_KEY;
    store.conflicts = 2;
    await updateAuthConfig(store, (auth) => ({ action: "put", auth: { ...auth, session_generation: auth.session_generation + 1 }, value: undefined }));
    expect(JSON.parse(store.text(AUTH_KEY)!).session_generation).toBe(2);
    store.conflicts = 8;
    await expect(updateAuthConfig(store, (auth) => ({ action: "put", auth: { ...auth, session_generation: auth.session_generation + 1 }, value: undefined }))).rejects.toMatchObject({ kind: "STORAGE_UNAVAILABLE" });
  });

  it("accepts only positive safe integer session generations", () => {
    expect(validAuthConfig({ ...authObject, session_generation: Number.MAX_SAFE_INTEGER })).toBe(true);
    expect(validAuthConfig({ ...authObject, session_generation: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
    expect(validAuthConfig({ ...authObject, session_generation: 0 })).toBe(false);
  });
});
