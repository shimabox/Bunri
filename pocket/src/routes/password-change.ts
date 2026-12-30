import type { Env } from "../env";
import { AuthConfigError, nextSessionGeneration, updateAuthConfig } from "../auth/auth-config";
import { constantTimeEqual, decodeBase64Url } from "../auth/credentials";
import { passwordMacDigest } from "../auth/password-mac";
import { checkPasswordProofPreconditions, concludePasswordProof, REAUTH_LANE } from "../auth/password-proof";
import { parsePasswordReplacement } from "../auth/password-replacement";
import { clearSessionCookie, createSession, sessionCookie, verifySession } from "../auth/session";
import { SETUP_KDF } from "../auth/setup";
import { exactJsonObject } from "../http/bounded-json";
import { errorResponse } from "../http/errors";
import { isSameOrigin } from "../http/origin";
import type { ObjectStore } from "../storage/object-store";
import { requireSession } from "./auth";

type ChangeOutcome = { generation: number } | "UNAUTHENTICATED" | "INVALID_CREDENTIALS";

export async function changePassword(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  const authenticated = await requireSession(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  const preconditions = await checkPasswordProofPreconditions(request, env, store, REAUTH_LANE);
  if (preconditions instanceof Response) return preconditions;
  const body = await exactJsonObject(request);
  if (body instanceof Response) return body;

  const encodedCurrentKey = body.current_derived_key;
  if (Object.keys(body).length !== 3 || typeof encodedCurrentKey !== "string") return errorResponse("BAD_REQUEST");
  const replacement = parsePasswordReplacement(body.kdf, body.derived_key);
  if (replacement instanceof Response) return replacement;
  const { salt, derivedKey } = replacement;
  let currentDerivedKey: Uint8Array;
  try { currentDerivedKey = decodeBase64Url(encodedCurrentKey, SETUP_KDF.dk_len); }
  catch {
    derivedKey.fill(0);
    return errorResponse("BAD_REQUEST");
  }

  // Checked before the attempt is reserved, so a misconfigured pepper never consumes the backoff.
  try { decodeBase64Url(env.PASSWORD_PEPPER, 32); }
  catch {
    currentDerivedKey.fill(0);
    derivedKey.fill(0);
    return errorResponse("AUTH_UNAVAILABLE");
  }

  let proof: { mac: Uint8Array } | Response;
  try { proof = await concludePasswordProof(env, store, authenticated, currentDerivedKey, preconditions); }
  finally { currentDerivedKey.fill(0); }
  if (proof instanceof Response) {
    derivedKey.fill(0);
    return proof;
  }
  const currentMac = proof.mac;

  let outcome: ChangeOutcome;
  try {
    let digest: string;
    try { digest = await passwordMacDigest(derivedKey, env.PASSWORD_PEPPER); }
    catch { return errorResponse("AUTH_UNAVAILABLE"); }
    finally { derivedKey.fill(0); }

    // Re-check the session and the proven MAC against each snapshot the conditional put depends on,
    // so a proof made for an earlier password or generation can never authorize the write.
    outcome = await updateAuthConfig<ChangeOutcome>(store, async (auth) => {
      let valid: boolean;
      try { valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY); }
      catch { throw new AuthConfigError("AUTH_UNAVAILABLE"); }
      if (!valid) return { action: "done", value: "UNAUTHENTICATED" };
      if (!constantTimeEqual(currentMac, decodeBase64Url(auth.password_mac.digest, 32))) {
        return { action: "done", value: "INVALID_CREDENTIALS" };
      }
      const generation = nextSessionGeneration(auth);
      return {
        action: "put",
        auth: {
          ...auth,
          kdf: { ...auth.kdf, salt },
          password_mac: { ...auth.password_mac, digest },
          session_generation: generation,
        },
        value: { generation },
      };
    });
  } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  } finally {
    currentMac.fill(0);
  }
  if (outcome === "UNAUTHENTICATED") return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
  if (outcome === "INVALID_CREDENTIALS") return errorResponse("INVALID_CREDENTIALS");

  // The write is already committed, so a cookie that cannot be issued still answers 204 and signs this device out.
  let cookie: string;
  try { cookie = sessionCookie(await createSession(outcome.generation, env.SESSION_HMAC_KEY)); }
  catch { cookie = clearSessionCookie(); }
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
}
