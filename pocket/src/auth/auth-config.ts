import { decodeBase64Url } from "./credentials";
import { AUTH_KEY } from "../protocol/keys";
import type { ObjectStore } from "../storage/object-store";
import { isPreconditionFailure } from "../storage/object-store";
import { stableJson } from "../protocol/stable-json";

export interface AuthConfig extends Record<string, unknown> {
  schema_version: 1;
  kdf: { name: "PBKDF2-HMAC-SHA256"; iterations: 600000; salt: string; dk_len: 32 };
  password_mac: { algorithm: "HMAC-SHA256"; digest: string };
  upload_token_hash: { algorithm: "SHA-256"; digest: string };
  session_generation: number;
  setup_complete: true;
}

export class AuthConfigError extends Error {
  constructor(readonly kind: "AUTH_UNAVAILABLE" | "STORAGE_UNAVAILABLE") {
    super(kind);
  }
}

export async function loadAuthConfig(store: ObjectStore): Promise<AuthConfig> {
  return (await loadAuthConfigSnapshot(store)).auth;
}

export type AuthState =
  | { state: "absent" }
  | { state: "complete"; auth: AuthConfig; etag: string }
  | { state: "invalid" }
  | { state: "storage-error" };

export async function readAuthState(store: ObjectStore): Promise<AuthState> {
  let result;
  try {
    result = await store.get(AUTH_KEY);
  } catch {
    return { state: "storage-error" };
  }
  if (result === null) return { state: "absent" };
  if (isPreconditionFailure(result)) return { state: "storage-error" };
  try {
    const value: unknown = JSON.parse(await new Response(result.body).text());
    return validAuthConfig(value)
      ? { state: "complete", auth: value, etag: result.etag }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

export interface AuthConfigSnapshot { auth: AuthConfig; etag: string }

export async function loadAuthConfigSnapshot(store: ObjectStore): Promise<AuthConfigSnapshot> {
  const result = await readAuthState(store);
  if (result.state === "complete") return { auth: result.auth, etag: result.etag };
  throw new AuthConfigError(result.state === "storage-error" ? "STORAGE_UNAVAILABLE" : "AUTH_UNAVAILABLE");
}

export type AuthConfigUpdate<T> =
  | { action: "done"; value: T }
  | { action: "put"; auth: AuthConfig; value: T };

export async function updateAuthConfig<T>(
  store: ObjectStore,
  update: (auth: AuthConfig) => Promise<AuthConfigUpdate<T>> | AuthConfigUpdate<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapshot = await loadAuthConfigSnapshot(store);
    const desired = await update(snapshot.auth);
    if (desired.action === "done") return desired.value;
    if (!validAuthConfig(desired.auth)) throw new AuthConfigError("AUTH_UNAVAILABLE");
    let result;
    try {
      result = await store.put(AUTH_KEY, stableJson(desired.auth), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { etagMatches: snapshot.etag },
      });
    } catch {
      throw new AuthConfigError("STORAGE_UNAVAILABLE");
    }
    if (!isPreconditionFailure(result)) return desired.value;
  }
  throw new AuthConfigError("STORAGE_UNAVAILABLE");
}

export function nextSessionGeneration(auth: AuthConfig): number {
  if (auth.session_generation === Number.MAX_SAFE_INTEGER) throw new AuthConfigError("AUTH_UNAVAILABLE");
  return auth.session_generation + 1;
}

export function validAuthConfig(value: unknown): value is AuthConfig {
  if (!record(value) || value.schema_version !== 1 || value.setup_complete !== true || !Number.isSafeInteger(value.session_generation) || (value.session_generation as number) <= 0) return false;
  if (!record(value.kdf) || value.kdf.name !== "PBKDF2-HMAC-SHA256" || value.kdf.iterations !== 600000 || value.kdf.dk_len !== 32) return false;
  if (!record(value.password_mac) || value.password_mac.algorithm !== "HMAC-SHA256") return false;
  if (!record(value.upload_token_hash) || value.upload_token_hash.algorithm !== "SHA-256") return false;
  try {
    decodeBase64Url(value.kdf.salt as string);
    if (decodeBase64Url(value.kdf.salt as string).length < 16) return false;
    decodeBase64Url(value.password_mac.digest as string, 32);
    decodeBase64Url(value.upload_token_hash.digest as string, 32);
  } catch {
    return false;
  }
  return true;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
