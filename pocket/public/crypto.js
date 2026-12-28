/**
 * @typedef {{name: string, iterations: number, salt: string, dk_len: number}} KdfParameters
 * @typedef {{derivedKey: string, elapsedMs: number}} DerivationResult
 */

/**
 * @param {string} password
 * @param {KdfParameters} kdf
 * @param {{subtle?: SubtleCrypto, now?: () => number}} [options]
 * @returns {Promise<DerivationResult>}
 */
export async function deriveKey(password, kdf, options = {}) {
  validateKdf(kdf);
  const subtle = options.subtle ?? globalThis.crypto?.subtle;
  if (subtle === undefined) throw new Error("WEB_CRYPTO_UNAVAILABLE");
  const now = options.now ?? (() => performance.now());
  const salt = decodeBase64Url(kdf.salt);
  const startedAt = now();
  const material = await subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: kdf.iterations },
    material,
    kdf.dk_len * 8,
  );
  return { derivedKey: encodeBase64Url(new Uint8Array(bits)), elapsedMs: now() - startedAt };
}

/** @param {KdfParameters} kdf */
export function validateKdf(kdf) {
  if (kdf.name !== "PBKDF2-HMAC-SHA256" || kdf.iterations !== 600_000 || kdf.dk_len !== 32) {
    throw new Error("UNSUPPORTED_KDF");
  }
  if (decodeBase64Url(kdf.salt).byteLength < 16) throw new Error("UNSUPPORTED_KDF");
}

/** @param {string} value */
export function decodeBase64Url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error("INVALID_BASE64URL");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** @param {Uint8Array} bytes */
export function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
