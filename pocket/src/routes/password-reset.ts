import type { Env } from "../env";
import { AuthConfigError, nextSessionGeneration, updateAuthConfig } from "../auth/auth-config";
import { passwordMacDigest } from "../auth/password-mac";
import { parsePasswordReplacement } from "../auth/password-replacement";
import { exactJsonObject, validateJsonRequest } from "../http/bounded-json";
import { errorResponse } from "../http/errors";
import type { ObjectStore } from "../storage/object-store";
import { requireUpload, uploadTokenMatches } from "./auth";

export async function resetPassword(request: Request, env: Env, store: ObjectStore): Promise<Response> {
  const authenticated = await requireUpload(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  const requestError = validateJsonRequest(request);
  if (requestError !== undefined) return requestError;
  const body = await exactJsonObject(request);
  if (body instanceof Response) return body;

  if (Object.keys(body).length !== 2) return errorResponse("BAD_REQUEST");
  const replacement = parsePasswordReplacement(body.kdf, body.derived_key);
  if (replacement instanceof Response) return replacement;
  const { salt, derivedKey } = replacement;

  let digest: string;
  try { digest = await passwordMacDigest(derivedKey, env.PASSWORD_PEPPER); }
  catch { return errorResponse("AUTH_UNAVAILABLE"); }
  finally { derivedKey.fill(0); }

  try {
    // Re-check the Bearer token against each snapshot the conditional put depends on,
    // so a token rotated concurrently can never authorize the write.
    const authorized = await updateAuthConfig(store, async (auth) => {
      if (!await uploadTokenMatches(request, auth)) return { action: "done", value: false };
      return {
        action: "put",
        auth: {
          ...auth,
          kdf: { ...auth.kdf, salt },
          password_mac: { ...auth.password_mac, digest },
          session_generation: nextSessionGeneration(auth),
        },
        value: true,
      };
    });
    if (!authorized) return errorResponse("UNAUTHENTICATED");
  } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
