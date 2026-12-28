import type { ObjectCondition, ObjectListPage, ObjectMetadata, ObjectStore, StoredObject } from "./object-store";

export const R2_LIST_PAGE_LIMIT = 1000;
export const R2_DELETE_BATCH_LIMIT = 1000;

export class R2ObjectStore implements ObjectStore {
  constructor(private readonly bucket: R2Bucket) {}

  async head(key: string): Promise<ObjectMetadata | null> {
    const object = await this.bucket.head(key);
    return object === null ? null : metadata(object);
  }

  async get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {},
  ): Promise<StoredObject | null | { preconditionFailed: true }> {
    const object = await this.bucket.get(key, {
      range: options.range,
      onlyIf: condition(options.onlyIf),
    });
    if (object === null) return null;
    if (!("body" in object)) return { preconditionFailed: true };
    return { ...metadata(object), body: object.body as ReadableStream<Uint8Array> };
  }

  async put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options: {
      contentType?: string;
      customMetadata?: Record<string, string>;
      sha256?: Uint8Array;
      onlyIf?: ObjectCondition;
    } = {},
  ): Promise<ObjectMetadata | { preconditionFailed: true }> {
    const object = await this.bucket.put(key, body, {
      httpMetadata: options.contentType === undefined ? undefined : { contentType: options.contentType },
      customMetadata: options.customMetadata,
      sha256: options.sha256,
      onlyIf: condition(options.onlyIf),
    });
    return object === null ? { preconditionFailed: true } : metadata(object);
  }

  async list(prefix: string, cursor?: string): Promise<ObjectListPage> {
    const page = await this.bucket.list({ prefix, cursor, limit: R2_LIST_PAGE_LIMIT });
    return page.truncated
      ? { keys: page.objects.map((object) => object.key), cursor: page.cursor }
      : { keys: page.objects.map((object) => object.key) };
  }

  async delete(keys: readonly string[]): Promise<void> {
    // R2 guarantees all keys are absent after resolution; a rejection is conservatively treated as possibly partial.
    for (let offset = 0; offset < keys.length; offset += R2_DELETE_BATCH_LIMIT) {
      await this.bucket.delete(keys.slice(offset, offset + R2_DELETE_BATCH_LIMIT));
    }
  }
}

function condition(value: ObjectCondition | undefined): R2Conditional | undefined {
  if (value === undefined) return undefined;
  return "etagMatches" in value ? { etagMatches: value.etagMatches } : { etagDoesNotMatch: "*" };
}

function metadata(object: R2Object): ObjectMetadata {
  return {
    key: object.key,
    size: object.size,
    etag: object.etag,
    httpEtag: object.httpEtag,
    contentType: object.httpMetadata?.contentType,
    customMetadata: object.customMetadata ?? {},
    sha256: object.checksums.toJSON().sha256,
    uploaded: object.uploaded,
  };
}
