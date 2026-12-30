import { env } from "cloudflare:workers";
import { stableJson } from "../../src/protocol/stable-json";
import { AUTH_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import type { Env } from "../../src/env";

export const fixtureEnv = env as unknown as Env;

export const authObject = {
  schema_version: 1,
  kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 },
  password_mac: { algorithm: "HMAC-SHA256", digest: "P9riTKMqvxIl42oLN2W3GWHSwm_wpNI5R9uMEVDF6TQ" },
  upload_token_hash: { algorithm: "SHA-256", digest: "9F3IKnUj0Ul0zqBQ4wKOi_BqjuhVqdYwNOu0-57MIwU" },
  session_generation: 1,
  setup_complete: true,
};

export const uploadToken = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8";
export const derivedKey = "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts";
export const reauthThrottleKey = "_system/reauth_throttle.json";

export async function seedAuth(): Promise<void> {
  await fixtureEnv.POCKET_BUCKET.put(AUTH_KEY, stableJson(authObject), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
  await fixtureEnv.POCKET_BUCKET.put(
    THROTTLE_KEY,
    stableJson({ failures: 0, not_before: null, updated_at: new Date().toISOString(), version: 1 }),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } },
  );
  // Setup never writes this state; it appears with the first token rotation or password change.
  await fixtureEnv.POCKET_BUCKET.delete(reauthThrottleKey);
}

export async function loginCookie(fetcher: { fetch(request: Request): Promise<Response> }): Promise<string> {
  const body = JSON.stringify({ derived_key: derivedKey });
  const response = await fetcher.fetch(new Request("https://example.test/api/v1/session", {
    method: "POST",
    headers: { Origin: "https://example.test", "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
    body,
  }));
  if (response.status !== 204) throw new Error(`Fixture login failed with status ${response.status}`);
  return response.headers.get("Set-Cookie")!.split(";", 1)[0]!;
}
