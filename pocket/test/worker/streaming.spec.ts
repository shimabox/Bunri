import { describe, expect, it } from "vitest";
import { uploadMedia } from "../../src/routes/upload";
import { readMedia } from "../../src/routes/media";
import { createSession } from "../../src/auth/session";
import { stableJson } from "../../src/protocol/stable-json";
import { AUTH_KEY, mediaKey } from "../../src/protocol/keys";
import type { Env } from "../../src/env";
import type { ObjectStore, StoredObject } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, uploadToken } from "../helpers/worker-fixture";

const digest = "01316c8ec960ebe91747508e865d42eef794073d8d6c17eeb87d6f495bcb760b";
const secret = "YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8";
const env = {
  PASSWORD_PEPPER: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8",
  SESSION_HMAC_KEY: secret,
  LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
} as unknown as Env;

describe("media streaming", () => {
  it("passes an upload request stream directly to the object store", async () => {
    const store = new MemoryObjectStore();
    await store.put(AUTH_KEY, stableJson(authObject));
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("BUNRI POCKET TEST AUDIO\n")); controller.close(); } });
    const request = new Request("https://example.test/api/v1/upload/media/0123456789ab/guitar.mp3", {
      method: "PUT",
      headers: { Authorization: `Bearer ${uploadToken}`, "Content-Type": "audio/mpeg", "Content-Length": "24", "X-Bunri-Content-SHA256": digest },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await uploadMedia(request, env, store, "0123456789ab", "guitar.mp3")).status).toBe(201);
    expect(store.puts.at(-1)?.bodyWasStream).toBe(true);
  });

  it("returns the exact storage stream without materializing it", async () => {
    const memory = new MemoryObjectStore();
    await memory.put(AUTH_KEY, stableJson(authObject));
    const key = mediaKey("0123456789ab", "guitar.mp3")!;
    await memory.put(key, new Uint8Array([1, 2, 3]), { contentType: "audio/mpeg" });
    const source = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); } });
    const store: ObjectStore = {
      list: async () => ({ keys: [] }),
      delete: async () => undefined,
      head: (candidate) => memory.head(candidate),
      put: (...args) => memory.put(...args),
      async get(candidate, options) {
        if (candidate !== key) return memory.get(candidate, options);
        const metadata = await memory.head(candidate);
        return { ...metadata!, body: source } satisfies StoredObject;
      },
    };
    const session = await createSession(1, secret);
    const response = await readMedia(new Request("https://example.test/api/v1/media/0123456789ab/guitar.mp3", { headers: { Cookie: `bp_session=${session}` } }), env, store, "0123456789ab", "guitar.mp3");
    expect(response.body).toBe(source);
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
  });
});
