import type { ObjectCondition, ObjectListPage, ObjectMetadata, ObjectStore, StoredObject } from "../../src/storage/object-store";

interface Entry { bytes: Uint8Array; metadata: ObjectMetadata }

export class MemoryObjectStore implements ObjectStore {
  readonly entries = new Map<string, Entry>();
  readonly puts: Array<{ key: string; bodyWasStream: boolean; condition?: ObjectCondition }> = [];
  readonly lists: Array<{ prefix: string; cursor?: string }> = [];
  readonly deletes: string[][] = [];
  readonly operations: Array<{ type: "list"; prefix: string; cursor?: string } | { type: "delete"; keys: string[] }> = [];
  conflicts = 0;
  conflictKey: string | undefined;
  onConflict: ((key: string) => Promise<void> | void) | undefined;
  pageSize = 1000;
  listFailures = new Set<number>();
  deleteFailures = new Set<number>();
  partialDeleteFailures = new Map<number, number>();
  onCleanup: ((operation: { type: "list" | "delete"; call: number }) => Promise<void> | void) | undefined;

  async head(key: string): Promise<ObjectMetadata | null> {
    return this.entries.get(key)?.metadata ?? null;
  }

  async get(key: string, options: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition } = {}): Promise<StoredObject | null | { preconditionFailed: true }> {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (!matches(entry, options.onlyIf)) return { preconditionFailed: true };
    const bytes = options.range === undefined ? entry.bytes : entry.bytes.slice(options.range.offset, options.range.offset + options.range.length);
    return { ...entry.metadata, body: new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array> };
  }

  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string, options: { contentType?: string; customMetadata?: Record<string, string>; sha256?: Uint8Array; onlyIf?: ObjectCondition } = {}): Promise<ObjectMetadata | { preconditionFailed: true }> {
    this.puts.push({ key, bodyWasStream: body instanceof ReadableStream, condition: options.onlyIf });
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
    if (options.sha256 !== undefined) {
      const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
      if (!equal(actual, options.sha256)) throw new Error("checksum mismatch");
    }
    const etag = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))).slice(0, 32);
    const current = this.entries.get(key);
    if (this.conflicts > 0 && (this.conflictKey === undefined || this.conflictKey === key)) {
      this.conflicts -= 1;
      await this.onConflict?.(key);
      return { preconditionFailed: true };
    }
    if (!matches(current, options.onlyIf)) return { preconditionFailed: true };
    const metadata: ObjectMetadata = {
      key,
      size: bytes.length,
      etag,
      httpEtag: `"${etag}"`,
      contentType: options.contentType,
      customMetadata: options.customMetadata ?? {},
      sha256: options.sha256 === undefined ? undefined : hex(options.sha256),
      uploaded: new Date(),
    };
    this.entries.set(key, { bytes, metadata });
    return metadata;
  }

  async list(prefix: string, cursor?: string): Promise<ObjectListPage> {
    const call = this.lists.length + 1;
    this.lists.push({ prefix, cursor });
    this.operations.push({ type: "list", prefix, cursor });
    await this.onCleanup?.({ type: "list", call });
    if (this.listFailures.has(call)) throw new Error("injected list failure");
    const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort();
    const offset = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid cursor");
    const page = keys.slice(offset, offset + this.pageSize);
    const next = offset + page.length;
    return next < keys.length ? { keys: page, cursor: String(next) } : { keys: page };
  }

  async delete(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const call = this.deletes.length + 1;
    const copied = [...keys];
    this.deletes.push(copied);
    this.operations.push({ type: "delete", keys: copied });
    await this.onCleanup?.({ type: "delete", call });
    const partial = this.partialDeleteFailures.get(call);
    if (partial !== undefined) {
      for (const key of copied.slice(0, partial)) this.entries.delete(key);
      throw new Error("injected partial delete failure");
    }
    if (this.deleteFailures.has(call)) throw new Error("injected delete failure");
    for (const key of copied) this.entries.delete(key);
  }

  text(key: string): string | undefined {
    const entry = this.entries.get(key);
    return entry === undefined ? undefined : new TextDecoder().decode(entry.bytes);
  }
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function matches(entry: Entry | undefined, condition: ObjectCondition | undefined): boolean {
  if (condition === undefined) return true;
  if ("doesNotExist" in condition) return entry === undefined;
  return entry?.metadata.etag === condition.etagMatches;
}
