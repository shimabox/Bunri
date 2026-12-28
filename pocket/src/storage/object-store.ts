export interface ObjectMetadata {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  contentType?: string;
  customMetadata: Record<string, string>;
  sha256?: string;
  uploaded: Date;
}

export interface StoredObject extends ObjectMetadata {
  body: ReadableStream<Uint8Array>;
}

export interface ObjectListPage {
  keys: string[];
  cursor?: string;
}

export type ObjectCondition = { etagMatches: string } | { doesNotExist: true };

export interface ObjectStore {
  head(key: string): Promise<ObjectMetadata | null>;
  get(key: string, options?: { range?: { offset: number; length: number }; onlyIf?: ObjectCondition }): Promise<StoredObject | null | { preconditionFailed: true }>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options?: {
      contentType?: string;
      customMetadata?: Record<string, string>;
      sha256?: Uint8Array;
      onlyIf?: ObjectCondition;
    },
  ): Promise<ObjectMetadata | { preconditionFailed: true }>;
  list(prefix: string, cursor?: string): Promise<ObjectListPage>;
  delete(keys: readonly string[]): Promise<void>;
}

export function isPreconditionFailure(value: unknown): value is { preconditionFailed: true } {
  return typeof value === "object" && value !== null && "preconditionFailed" in value;
}
