import { errorResponse } from "../http/errors";
import { decodeBase64Url } from "./credentials";
import { SETUP_KDF } from "./setup";

// Validates the salt and derived key that replace a viewing password.
// The caller zeroes the returned derived key after use.
export function parsePasswordReplacement(kdf: unknown, encodedKey: unknown): { salt: string; derivedKey: Uint8Array } | Response {
  if (!record(kdf) || typeof encodedKey !== "string") return errorResponse("BAD_REQUEST");
  if (
    Object.keys(kdf).length !== 4 ||
    typeof kdf.name !== "string" ||
    typeof kdf.iterations !== "number" ||
    typeof kdf.salt !== "string" ||
    typeof kdf.dk_len !== "number"
  ) return errorResponse("BAD_REQUEST");
  if (kdf.name !== SETUP_KDF.name || kdf.iterations !== SETUP_KDF.iterations || kdf.dk_len !== SETUP_KDF.dk_len) {
    return errorResponse("UNSUPPORTED_KDF");
  }
  const salt = kdf.salt;
  try {
    decodeBase64Url(salt, 16);
    return { salt, derivedKey: decodeBase64Url(encodedKey, SETUP_KDF.dk_len) };
  } catch {
    return errorResponse("BAD_REQUEST");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
