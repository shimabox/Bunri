import type { Env } from "../env";
import { AuthConfigError, nextSessionGeneration, updateAuthConfig, type AuthConfig } from "../auth/auth-config";
import { constantTimeEqual, decodeBase64Url, encodeBase64Url, sha256Utf8 } from "../auth/credentials";
import { REAUTH_LANE, verifyPasswordProof } from "../auth/password-proof";
import { clearSessionCookie, verifySession } from "../auth/session";
import { errorResponse } from "../http/errors";
import { isSameOrigin } from "../http/origin";
import type { ObjectStore } from "../storage/object-store";
import { requireSession } from "./auth";

class SessionVerificationError extends Error {}

type RotationOutcome = "ROTATED" | "UNAUTHENTICATED" | "INVALID_CREDENTIALS";

export async function logoutAllSessions(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const clearCookieHeaders = { "Set-Cookie": clearSessionCookie(), "Cache-Control": "no-store" };
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  let observedValidSession = false;
  try {
    await updateAuthConfig(store, async (auth) => {
      let valid: boolean;
      try { valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY); }
      catch { throw new AuthConfigError("AUTH_UNAVAILABLE"); }
      if (!valid) {
        if (observedValidSession) return { action: "done", value: undefined };
        throw new SessionVerificationError();
      }
      observedValidSession = true;
      return {
        action: "put",
        auth: { ...auth, session_generation: nextSessionGeneration(auth) },
        value: undefined,
      };
    });
    return new Response(null, { status: 204, headers: clearCookieHeaders });
  } catch (error) {
    if (error instanceof SessionVerificationError) return errorResponse("UNAUTHENTICATED", { headers: clearCookieHeaders });
    return authFailure(error);
  }
}

export async function rotateUploadToken(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  const authenticated = await requireSession(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  const proof = await verifyPasswordProof(request, env, store, authenticated, REAUTH_LANE);
  if (proof instanceof Response) return proof;
  const currentMac = proof.mac;

  let token: string;
  let outcome: RotationOutcome;
  try {
    token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    let digest: string;
    try { digest = encodeBase64Url(await sha256Utf8(token)); }
    catch { return errorResponse("AUTH_UNAVAILABLE"); }

    // Re-check the session and the proven MAC against each snapshot the conditional put depends on,
    // so a session or password revoked after the proof can never replace the upload token.
    outcome = await updateAuthConfig<RotationOutcome>(store, async (auth) => {
      let valid: boolean;
      try { valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY); }
      catch { throw new AuthConfigError("AUTH_UNAVAILABLE"); }
      if (!valid) return { action: "done", value: "UNAUTHENTICATED" };
      if (!constantTimeEqual(currentMac, decodeBase64Url(auth.password_mac.digest, 32))) {
        return { action: "done", value: "INVALID_CREDENTIALS" };
      }
      const updated: AuthConfig = {
        ...auth,
        upload_token_hash: { algorithm: "SHA-256", digest },
      };
      return { action: "put", auth: updated, value: "ROTATED" };
    });
  } catch (error) {
    return authFailure(error);
  } finally {
    currentMac.fill(0);
  }
  if (outcome === "UNAUTHENTICATED") return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
  if (outcome === "INVALID_CREDENTIALS") return errorResponse("INVALID_CREDENTIALS");
  return new Response(JSON.stringify({ schema_version: 1, upload_token: token }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function authFailure(error: unknown, headers?: HeadersInit): Response {
  return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE", { headers });
}
