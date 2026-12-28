import type { AuthConfig } from "./auth-config";
import { constantTimeEqual, decodeBase64Url, encodeBase64Url, hmacSha256 } from "./credentials";

const encoder = new TextEncoder();
export const SESSION_SECONDS = 2_592_000;
export const SESSION_COOKIE = "bp_session";

interface SessionPayload { generation: number; issued_at: number; expires_at: number }

export async function createSession(generation: number, keyText: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const payload: SessionPayload = { generation, issued_at: now, expires_at: now + SESSION_SECONDS };
  const encoded = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
  const input = `v1.${encoded}`;
  const signature = encodeBase64Url(await hmacSha256(decodeBase64Url(keyText, 32), input));
  return `${input}.${signature}`;
}

export async function verifySession(cookieHeader: string | null, auth: AuthConfig, keyText: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const value = cookieHeader?.split(/;\s*/).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (value === undefined) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  try {
    const signature = decodeBase64Url(parts[2]!, 32);
    const expected = await hmacSha256(decodeBase64Url(keyText, 32), `${parts[0]}.${parts[1]}`);
    if (!constantTimeEqual(signature, expected)) return false;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]!))) as Partial<SessionPayload>;
    return Number.isInteger(payload.generation) && payload.generation === auth.session_generation &&
      Number.isInteger(payload.issued_at) && Number.isInteger(payload.expires_at) &&
      payload.issued_at! <= now && payload.expires_at! > now &&
      payload.expires_at! - payload.issued_at! === SESSION_SECONDS;
  } catch {
    return false;
  }
}

export function sessionCookie(value: string): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}
