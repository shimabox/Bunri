import type { AuthConfig } from "./auth-config";
import {
  constantTimeEqual,
  decodeBase64Url,
  encodeBase64Url,
  hmacSha256,
  sha256Bytes,
  sha256Utf8,
} from "./credentials";
import { passwordMacDigest } from "./password-mac";

const encoder = new TextEncoder();
const SETUP_TOKEN_DOMAIN = encoder.encode("bunri-pocket/setup-token/v1\0");
export const SETUP_COOKIE = "bp_setup";
export const SETUP_SECONDS = 600;
export const SETUP_KDF = {
  name: "PBKDF2-HMAC-SHA256" as const,
  iterations: 600000 as const,
  dk_len: 32 as const,
};

interface SetupPayload {
  purpose: "setup";
  issued_at: number;
  expires_at: number;
  salt: string;
}

export async function setupTokenDigest(token: string): Promise<Uint8Array | undefined> {
  let tokenBytes: Uint8Array;
  try {
    if (token.length !== 43) return undefined;
    tokenBytes = decodeBase64Url(token, 32);
  } catch {
    return undefined;
  }
  const input = new Uint8Array(SETUP_TOKEN_DOMAIN.length + tokenBytes.length);
  input.set(SETUP_TOKEN_DOMAIN);
  input.set(tokenBytes, SETUP_TOKEN_DOMAIN.length);
  return sha256Bytes(input);
}

export async function verifySetupToken(token: string, verifierText: string | undefined): Promise<boolean> {
  const actual = await setupTokenDigest(token);
  if (actual === undefined) return false;
  let expected: Uint8Array;
  try { expected = decodeBase64Url(verifierText ?? "", 32); }
  catch { throw new Error("Invalid setup verifier"); }
  return constantTimeEqual(actual, expected);
}

export async function createSetupAuthorization(
  keyText: string,
  now = Math.floor(Date.now() / 1000),
): Promise<{ cookie: string; kdf: AuthConfig["kdf"] }> {
  const salt = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payload: SetupPayload = { purpose: "setup", issued_at: now, expires_at: now + SETUP_SECONDS, salt };
  const encoded = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
  const input = `v1.${encoded}`;
  const signature = encodeBase64Url(await hmacSha256(decodeBase64Url(keyText, 32), input));
  return {
    cookie: `${input}.${signature}`,
    kdf: { ...SETUP_KDF, salt },
  };
}

export async function verifySetupAuthorization(
  cookieHeader: string | null,
  keyText: string,
  now = Math.floor(Date.now() / 1000),
): Promise<AuthConfig["kdf"] | undefined> {
  const value = cookieHeader?.split(/;\s*/).find((part) => part.startsWith(`${SETUP_COOKIE}=`))?.slice(SETUP_COOKIE.length + 1);
  if (value === undefined) return undefined;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return undefined;
  try {
    const signature = decodeBase64Url(parts[2]!, 32);
    const expected = await hmacSha256(decodeBase64Url(keyText, 32), `${parts[0]}.${parts[1]}`);
    if (!constantTimeEqual(signature, expected)) return undefined;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]!))) as unknown;
    if (!record(payload) || Object.keys(payload).length !== 4 || payload.purpose !== "setup") return undefined;
    if (!Number.isInteger(payload.issued_at) || !Number.isInteger(payload.expires_at)) return undefined;
    if ((payload.issued_at as number) > now || (payload.expires_at as number) <= now) return undefined;
    if ((payload.expires_at as number) - (payload.issued_at as number) !== SETUP_SECONDS) return undefined;
    if (typeof payload.salt !== "string" || decodeBase64Url(payload.salt, 16).length !== 16) return undefined;
    return { ...SETUP_KDF, salt: payload.salt };
  } catch {
    return undefined;
  }
}

export function setupCookie(value: string): string {
  return `${SETUP_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=${SETUP_SECONDS}`;
}

export function clearSetupCookie(): string {
  return `${SETUP_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=0`;
}

export async function buildAuthConfig(
  derivedKey: Uint8Array,
  kdf: AuthConfig["kdf"],
  pepperText: string,
  uploadToken: string,
): Promise<AuthConfig> {
  return {
    schema_version: 1,
    kdf,
    password_mac: { algorithm: "HMAC-SHA256", digest: await passwordMacDigest(derivedKey, pepperText) },
    upload_token_hash: { algorithm: "SHA-256", digest: encodeBase64Url(await sha256Utf8(uploadToken)) },
    session_generation: initialSessionGeneration(),
    setup_complete: true,
  };
}

// Starting from 48 random bits keeps cookies issued for an earlier auth object from matching a recreated one.
function initialSessionGeneration(): number {
  let random = 0;
  for (const byte of crypto.getRandomValues(new Uint8Array(6))) random = random * 256 + byte;
  return 2 ** 32 + random;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
