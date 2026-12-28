import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { R2_DELETE_BATCH_LIMIT, R2_LIST_PAGE_LIMIT, R2ObjectStore } from "../../src/storage/r2-object-store";
import { isPreconditionFailure } from "../../src/storage/object-store";

describe("R2 object store adapter", () => {
  it("honors non-existence conditional puts in the real Workers R2 binding", async () => {
    const store = new R2ObjectStore((env as unknown as { POCKET_BUCKET: R2Bucket }).POCKET_BUCKET);
    const first = await store.put("test/create-once.json", "{}\n", { onlyIf: { doesNotExist: true } });
    expect(isPreconditionFailure(first)).toBe(false);
    const second = await store.put("test/create-once.json", "{}\n", { onlyIf: { doesNotExist: true } });
    expect(isPreconditionFailure(second)).toBe(true);
  });

  it("maps metadata, ranges, and exact ETag conditions", async () => {
    const store = new R2ObjectStore((env as unknown as { POCKET_BUCKET: R2Bucket }).POCKET_BUCKET);
    const put = await store.put("test/range.bin", new Uint8Array([0, 1, 2, 3]), { contentType: "audio/mpeg", customMetadata: { size: "4" } });
    expect(isPreconditionFailure(put)).toBe(false);
    if (isPreconditionFailure(put)) return;
    const ranged = await store.get("test/range.bin", { range: { offset: 1, length: 2 }, onlyIf: { etagMatches: put.etag } });
    expect(ranged).not.toBeNull();
    expect(isPreconditionFailure(ranged)).toBe(false);
    if (ranged === null || isPreconditionFailure(ranged)) return;
    expect(Array.from(new Uint8Array(await new Response(ranged.body).arrayBuffer()))).toEqual([1, 2]);
    expect(ranged.httpEtag).toMatch(/^".+"$/);
  });

  it("lists only a prefix and maps the truncated cursor", async () => {
    const calls: R2ListOptions[] = [];
    const bucket = {
      list: async (options: R2ListOptions): Promise<R2Objects> => {
        calls.push(options);
        return { objects: [{ key: "tracks/0123456789ab/a.mp3" } as R2Object], delimitedPrefixes: [], truncated: true, cursor: "next-page" };
      },
    } as unknown as R2Bucket;
    const page = await new R2ObjectStore(bucket).list("tracks/0123456789ab/", "cursor-1");
    expect(calls).toEqual([{ prefix: "tracks/0123456789ab/", cursor: "cursor-1", limit: R2_LIST_PAGE_LIMIT }]);
    expect(calls[0]).not.toHaveProperty("delimiter");
    expect(page).toEqual({ keys: ["tracks/0123456789ab/a.mp3"], cursor: "next-page" });
  });

  it("filters list results by prefix in the real binding", async () => {
    const store = new R2ObjectStore((env as unknown as { POCKET_BUCKET: R2Bucket }).POCKET_BUCKET);
    const scope = `test/list-${crypto.randomUUID()}`;
    const included = `${scope}/included/one.txt`;
    const excluded = `${scope}/excluded/two.txt`;
    await store.put(included, "one");
    await store.put(excluded, "two");
    expect((await store.list(`${scope}/included/`)).keys).toEqual([included]);
    await store.delete([included, excluded]);
  });

  it("deletes in official-size batches and treats an empty batch as a no-op", async () => {
    const calls: Array<string | string[]> = [];
    const bucket = { delete: async (keys: string | string[]) => { calls.push(keys); } } as unknown as R2Bucket;
    const store = new R2ObjectStore(bucket);
    await store.delete([]);
    await store.delete(Array.from({ length: R2_DELETE_BATCH_LIMIT + 1 }, (_, index) => `prefix/${index}`));
    expect(calls.map((keys) => typeof keys === "string" ? 1 : keys.length)).toEqual([R2_DELETE_BATCH_LIMIT, 1]);
  });

  it("deletes existing and absent keys through the real binding", async () => {
    const store = new R2ObjectStore((env as unknown as { POCKET_BUCKET: R2Bucket }).POCKET_BUCKET);
    await store.put("test/delete-existing.txt", "value");
    await expect(store.delete(["test/delete-existing.txt", "test/delete-absent.txt"])).resolves.toBeUndefined();
    expect(await store.head("test/delete-existing.txt")).toBeNull();
  });
});
