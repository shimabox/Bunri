import { decodeBase64Url, encodeBase64Url, hmacSha256 } from "./credentials";

export async function passwordMacDigest(derivedKey: Uint8Array, pepperText: string): Promise<string> {
  const pepper = decodeBase64Url(pepperText, 32);
  return encodeBase64Url(await hmacSha256(pepper, derivedKey));
}
