import { env as workerEnv, exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { uploadMedia } from "../../src/routes/upload";
import { stableJson } from "../../src/protocol/stable-json";
import { AUTH_KEY, mediaKey } from "../../src/protocol/keys";
import { R2ObjectStore } from "../../src/storage/r2-object-store";
import type { Env } from "../../src/env";
import type { ObjectCondition, ObjectMetadata } from "../../src/storage/object-store";
import { MemoryObjectStore } from "../helpers/memory-object-store";
import { authObject, fixtureEnv, seedAuth, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const base = "https://example.test/api/v1/upload/media/0123456789ab/guitar.mp3";
const bytes = new TextEncoder().encode("BUNRI POCKET TEST AUDIO\n");
const digest = "01316c8ec960ebe91747508e865d42eef794073d8d6c17eeb87d6f495bcb760b";
const directEnv = workerEnv as unknown as Env;
const r2StreamProbeEnabled = (workerEnv as unknown as { BUNRI_R2_STREAM_PROBE: string }).BUNRI_R2_STREAM_PROBE === "1";

describe("media upload", () => {
  beforeEach(seedAuth);

  it("streams a valid MP3 with checksum metadata and supports HEAD", async () => {
    const created = await worker.fetch(request(bytes));
    expect(created.status).toBe(201);
    expect(created.headers.get("Content-Length")).toBe("0");
    expect(created.headers.get("ETag")).not.toBeNull();
    expect(created.headers.get("X-Bunri-Content-SHA256")).toBe(digest);
    expect(await created.text()).toBe("");
    const head = await worker.fetch(new Request(base, { method: "HEAD", headers: authorization() }));
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("24");
    expect(head.headers.get("X-Bunri-Content-SHA256")).toBe(digest);
    expect((await r2Snapshot(mediaKey("0123456789ab", "guitar.mp3")!))?.body).toBe("BUNRI POCKET TEST AUDIO\n");
    const replacement = new TextEncoder().encode("REPLACED MEDIA\n");
    const replacementDigest = await sha256(replacement);
    const replaced = await worker.fetch(request(replacement, { "X-Bunri-Content-SHA256": replacementDigest }));
    expect(replaced.status).toBe(200);
    expect(replaced.headers.get("Content-Length")).toBe("0");
    expect(replaced.headers.get("ETag")).not.toBeNull();
    expect(replaced.headers.get("X-Bunri-Content-SHA256")).toBe(replacementDigest);
    expect(await replaced.text()).toBe("");
    expect((await r2Snapshot(mediaKey("0123456789ab", "guitar.mp3")!))?.body).toBe("REPLACED MEDIA\n");
  });

  it.each(["guitar.left.mp3", "guitar.right.mp3"])("creates, replaces, and describes the pan split asset %s", async (asset) => {
    const key = mediaKey("0123456789ab", asset)!;
    expect(key).toBe(`tracks/0123456789ab/${asset}`);
    await fixtureEnv.POCKET_BUCKET.delete(key);
    const created = await worker.fetch(requestAt(asset, bytes));
    expect(created.status).toBe(201);
    expect(created.headers.get("X-Bunri-Content-SHA256")).toBe(digest);
    const head = await worker.fetch(directHead(asset));
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("24");
    expect(head.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(head.headers.get("X-Bunri-Content-SHA256")).toBe(digest);
    const replacement = new TextEncoder().encode(`REPLACED ${asset}\n`);
    const replacementDigest = await sha256(replacement);
    const replaced = await worker.fetch(requestAt(asset, replacement, { "X-Bunri-Content-SHA256": replacementDigest }));
    expect(replaced.status).toBe(200);
    expect(replaced.headers.get("X-Bunri-Content-SHA256")).toBe(replacementDigest);
    expect((await r2Snapshot(key))?.body).toBe(`REPLACED ${asset}\n`);
    const before = await r2Snapshot(key);
    const mismatch = await worker.fetch(requestAt(asset, bytes, { "X-Bunri-Content-SHA256": "0".repeat(64) }));
    await expectError(mismatch, 422, "CONTENT_MISMATCH");
    expect(await r2Snapshot(key)).toEqual(before);
  });

  it.each(["guitar.center.mp3", "guitar.left.backing.mp3", "original.left.mp3", "Guitar.left.mp3", "guitar.left.MP3"])(
    "rejects the noncanonical pan split asset %s before writing",
    async (asset) => {
      const response = await worker.fetch(requestAt(asset, bytes));
      await expectError(response, 400, "INVALID_OBJECT_PATH");
      expect(await fixtureEnv.POCKET_BUCKET.head(`tracks/0123456789ab/${asset}`)).toBeNull();
    },
  );

  it.each([
    ["shorter", 4096, 1024],
    ["longer", 1024, 4096],
  ])("rejects a %s body before replacing an existing object", async (_case, declaredLength, actualLength) => {
    const key = mediaKey("0123456789ab", "guitar.mp3")!;
    await fixtureEnv.POCKET_BUCKET.put(key, "original", {
      httpMetadata: { contentType: "audio/mpeg" },
      customMetadata: { sha256: "1".repeat(64), size: "8", marker: "keep" },
    });
    const before = await r2Snapshot(key);
    const body = new Uint8Array(actualLength).fill(7);
    const response = await uploadMedia(
      await directMismatchRequest("guitar.mp3", body, declaredLength),
      directEnv,
      bufferedR2Store(),
      "0123456789ab",
      "guitar.mp3",
    );
    await expectError(response, 422, "CONTENT_MISMATCH");
    expect(await r2Snapshot(key)).toEqual(before);
  });

  it("does not create an object when the declared length differs from the body", async () => {
    const key = mediaKey("0123456789ab", "bass.mp3")!;
    const body = new Uint8Array(1024).fill(3);
    const response = await uploadMedia(
      await directMismatchRequest("bass.mp3", body, 4096),
      directEnv,
      bufferedR2Store(),
      "0123456789ab",
      "bass.mp3",
    );
    await expectError(response, 422, "CONTENT_MISMATCH");
    expect(await fixtureEnv.POCKET_BUCKET.head(key)).toBeNull();
  });

  it.each(["guitar.mp3", "bass.mp3"])("rejects a checksum-only mismatch without changing %s", async (asset) => {
    const key = mediaKey("0123456789ab", asset)!;
    if (asset === "guitar.mp3") {
      await fixtureEnv.POCKET_BUCKET.put(key, "original", {
        httpMetadata: { contentType: "audio/mpeg" },
        customMetadata: { sha256: "2".repeat(64), size: "8", marker: "keep" },
      });
    }
    const before = await r2Snapshot(key);
    const response = await worker.fetch(requestAt(asset, bytes, { "X-Bunri-Content-SHA256": "0".repeat(64) }));
    await expectError(response, 422, "CONTENT_MISMATCH");
    expect(await r2Snapshot(key)).toEqual(before);
  });

  it("passes the fixed-length readable stream to the object store", async () => {
    const store = await memoryStore();
    const response = await uploadMedia(directRequest("guitar.mp3", bytes), directEnv, store, "0123456789ab", "guitar.mp3");
    expect(response.status).toBe(201);
    expect(store.puts.at(-1)?.bodyWasStream).toBe(true);
  });

  it.each(["existing", "new"])("settles both operations when put rejects after consuming the %s object body", async (state) => {
    const store = await memoryStore(ConsumeThenRejectStore);
    const asset = state === "existing" ? "guitar.mp3" : "bass.mp3";
    const key = mediaKey("0123456789ab", asset)!;
    if (state === "existing") await seedMedia(store, key);
    const before = memorySnapshot(store, key);
    store.rejectMedia = true;
    const response = await uploadMedia(directRequest(asset, bytes), directEnv, store, "0123456789ab", asset);
    await expectError(response, 503, "STORAGE_UNAVAILABLE");
    expect(store.putSettled).toBe(true);
    expect(memorySnapshot(store, key)).toEqual(before);
    if (state === "new") expect((await uploadMedia(directHead(asset), directEnv, store, "0123456789ab", asset)).status).toBe(404);
  });

  it.each(["existing", "new"])("settles the pipe when put rejects first for the %s object", async (state) => {
    const store = await memoryStore(ImmediateRejectStore);
    const asset = state === "existing" ? "guitar.mp3" : "bass.mp3";
    const key = mediaKey("0123456789ab", asset)!;
    if (state === "existing") await seedMedia(store, key);
    const before = memorySnapshot(store, key);
    store.rejectMedia = true;
    const pendingBody = cancellableDirectRequest(asset, bytes);
    const response = await uploadMedia(pendingBody.request, directEnv, store, "0123456789ab", asset);
    await expectError(response, 503, "STORAGE_UNAVAILABLE");
    expect(store.putSettled).toBe(true);
    await expect(pendingBody.cancelled).resolves.toBeUndefined();
    expect(memorySnapshot(store, key)).toEqual(before);
    if (state === "new") expect((await uploadMedia(directHead(asset), directEnv, store, "0123456789ab", asset)).status).toBe(404);
  });

  it("treats successful storage with inconsistent metadata as unavailable", async () => {
    const store = await memoryStore(InconsistentMetadataStore);
    store.alterMediaMetadata = true;
    const response = await uploadMedia(directRequest("guitar.mp3", bytes), directEnv, store, "0123456789ab", "guitar.mp3");
    await expectError(response, 503, "STORAGE_UNAVAILABLE");
  });

  it("rejects invalid paths and upload contracts before writing", async () => {
    const invalidPath = await worker.fetch(new Request(base.replace("guitar.mp3", "original.backing.mp3"), { method: "PUT", headers: authorization(), body: bytes }));
    expect(invalidPath.status).toBe(400);
    const noLengthBody = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    const noLength = await worker.fetch(new Request(base, { method: "PUT", headers: { ...authorization(), "Content-Type": "audio/mpeg", "X-Bunri-Content-SHA256": digest }, body: noLengthBody, duplex: "half" } as RequestInit));
    expect(noLength.status).toBe(411);
    const wrongType = await worker.fetch(request(bytes, { "Content-Type": "audio/wav" }));
    expect(wrongType.status).toBe(415);
    const badHash = await worker.fetch(request(bytes, { "X-Bunri-Content-SHA256": "bad" }));
    expect(badHash.status).toBe(400);
  });
});

// This opt-in probe exercises the real R2 streaming put path with an errored
// FixedLengthStream. Run it with
// `BUNRI_R2_STREAM_PROBE=1 npx vitest run --project worker test/worker/upload-media.spec.ts`.
// Miniflare diagnostics from the rejected streaming writes are expected.
describe.skipIf(!r2StreamProbeEnabled)("R2 streaming length mismatch probe", () => {
  beforeEach(seedAuth);

  it.each([
    ["shorter", "existing", "guitar.mp3", 4096, 1024],
    ["longer", "existing", "guitar.mp3", 1024, 4096],
    ["shorter", "new", "bass.mp3", 4096, 1024],
    ["longer", "new", "bass.mp3", 1024, 4096],
  ])("rejects a %s body when the target is %s", async (_case, state, asset, declaredLength, actualLength) => {
    const key = mediaKey("0123456789ab", asset)!;
    if (state === "existing") {
      await fixtureEnv.POCKET_BUCKET.put(key, "original", {
        httpMetadata: { contentType: "audio/mpeg" },
        customMetadata: { sha256: "4".repeat(64), size: "8", marker: "keep" },
      });
    }
    const before = await r2Snapshot(key);
    const body = new Uint8Array(actualLength).fill(5);
    const response = await uploadMedia(
      await directMismatchRequest(asset, body, declaredLength),
      directEnv,
      new R2ObjectStore(directEnv.POCKET_BUCKET),
      "0123456789ab",
      asset,
    );
    await expectError(response, 422, "CONTENT_MISMATCH");
    if (state === "existing") expect(await r2Snapshot(key)).toEqual(before);
    else expect(await fixtureEnv.POCKET_BUCKET.head(key)).toBeNull();
  });
});

function authorization(): Record<string, string> {
  return { Authorization: `Bearer ${uploadToken}` };
}

function request(body: Uint8Array, overrides: Record<string, string> = {}): Request {
  return requestAt("guitar.mp3", body, overrides);
}

function requestAt(asset: string, body: Uint8Array, overrides: Record<string, string> = {}): Request {
  return new Request(base.replace("guitar.mp3", asset), {
    method: "PUT",
    headers: {
      ...authorization(),
      "Content-Type": "audio/mpeg",
      "Content-Length": String(body.length),
      "X-Bunri-Content-SHA256": digest,
      ...overrides,
    },
    body: body.buffer as ArrayBuffer,
  });
}

async function sha256(body: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body as BufferSource));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function r2Snapshot(key: string): Promise<{ body: string; etag: string; customMetadata: Record<string, string> } | null> {
  const object = await fixtureEnv.POCKET_BUCKET.get(key);
  return object === null ? null : { body: await object.text(), etag: object.etag, customMetadata: object.customMetadata ?? {} };
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toMatchObject({ error: { code } });
}

async function memoryStore<T extends MemoryObjectStore>(Store: new () => T = MemoryObjectStore as new () => T): Promise<T> {
  const store = new Store();
  await store.put(AUTH_KEY, stableJson(authObject));
  return store;
}

function directRequest(asset: string, body: Uint8Array): Request {
  return new Request(base.replace("guitar.mp3", asset), {
    method: "PUT",
    headers: {
      ...authorization(),
      "Content-Type": "audio/mpeg",
      "Content-Length": String(body.length),
      "X-Bunri-Content-SHA256": digest,
    },
    body: body.buffer as ArrayBuffer,
  });
}

async function directMismatchRequest(asset: string, body: Uint8Array, declaredLength: number): Promise<Request> {
  const stream = new Blob([body.buffer as ArrayBuffer]).stream();
  return new Request(base.replace("guitar.mp3", asset), {
    method: "PUT",
    headers: {
      ...authorization(),
      "Content-Type": "audio/mpeg",
      "Content-Length": String(declaredLength),
      "X-Bunri-Content-SHA256": await sha256(body),
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
}

function bufferedR2Store(): R2ObjectStore {
  const store = new R2ObjectStore(directEnv.POCKET_BUCKET);
  const put = store.put.bind(store);
  store.put = async (key, body, options) => {
    const buffered = body instanceof ReadableStream
      ? new Uint8Array(await new Response(body).arrayBuffer())
      : body;
    return put(key, buffered, options);
  };
  return store;
}

function directHead(asset: string): Request {
  return new Request(base.replace("guitar.mp3", asset), { method: "HEAD", headers: authorization() });
}

function cancellableDirectRequest(asset: string, body: Uint8Array): { request: Request; cancelled: Promise<void> } {
  let markCancelled: (() => void) | undefined;
  const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(body); },
    cancel() { markCancelled?.(); },
  });
  const request = new Request(base.replace("guitar.mp3", asset), {
    method: "PUT",
    headers: {
      ...authorization(),
      "Content-Type": "audio/mpeg",
      "Content-Length": String(body.length),
      "X-Bunri-Content-SHA256": digest,
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
  return { request, cancelled };
}

async function seedMedia(store: MemoryObjectStore, key: string): Promise<void> {
  await store.put(key, "original", { contentType: "audio/mpeg", customMetadata: { sha256: "3".repeat(64), size: "8", marker: "keep" } });
}

function memorySnapshot(store: MemoryObjectStore, key: string): { body: string | undefined; metadata: ObjectMetadata | null } {
  return { body: store.text(key), metadata: store.entries.get(key)?.metadata ?? null };
}

class ConsumeThenRejectStore extends MemoryObjectStore {
  rejectMedia = false;
  putSettled = false;

  override async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string, options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {}): Promise<ObjectMetadata | { preconditionFailed: true }> {
    if (!this.rejectMedia) return super.put(key, body, options);
    try {
      if (body instanceof ReadableStream) await new Response(body).arrayBuffer();
      throw new Error("injected storage failure");
    } finally {
      this.putSettled = true;
    }
  }
}

class ImmediateRejectStore extends MemoryObjectStore {
  rejectMedia = false;
  putSettled = false;

  override async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string, options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {}): Promise<ObjectMetadata | { preconditionFailed: true }> {
    if (!this.rejectMedia) return super.put(key, body, options);
    this.puts.push({ key, bodyWasStream: body instanceof ReadableStream, condition: options.onlyIf });
    this.putSettled = true;
    throw new Error("injected immediate storage failure");
  }
}

class InconsistentMetadataStore extends MemoryObjectStore {
  alterMediaMetadata = false;

  override async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string, options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {}): Promise<ObjectMetadata | { preconditionFailed: true }> {
    const result = await super.put(key, body, options);
    return this.alterMediaMetadata && !("preconditionFailed" in result) ? { ...result, size: result.size + 1 } : result;
  }
}
