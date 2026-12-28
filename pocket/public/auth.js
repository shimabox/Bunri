import { deriveKey } from "./crypto.js";

/**
 * @typedef {import("./crypto.js").KdfParameters} KdfParameters
 * @typedef {{authParams(): Promise<{kdf: KdfParameters}>, login(derivedKey: string): Promise<void>}} LoginApi
 */

/**
 * @param {{
 *   password: string,
 *   api: LoginApi,
 *   debug: boolean,
 *   onTiming?: (elapsedMs: number) => void,
 *   derive?: typeof deriveKey,
 * }} options
 */
export async function loginWithPassword(options) {
  await passwordAction({ ...options, action: (derivedKey) => options.api.login(derivedKey) });
}

/**
 * @template T
 * @param {{
 *   password: string,
 *   api: {authParams(): Promise<{kdf: KdfParameters}>},
 *   action: (derivedKey: string) => Promise<T>,
 *   debug?: boolean,
 *   onTiming?: (elapsedMs: number) => void,
 *   derive?: typeof deriveKey,
 * }} options
 * @returns {Promise<T>}
 */
export async function passwordAction(options) {
  const parameters = await options.api.authParams();
  const derive = options.derive ?? deriveKey;
  let derivedKey = "";
  let elapsedMs = Number.NaN;
  try {
    const result = await derive(options.password, parameters.kdf);
    derivedKey = result.derivedKey;
    elapsedMs = result.elapsedMs;
    return await options.action(derivedKey);
  } finally {
    derivedKey = "";
    if (options.debug && Number.isFinite(elapsedMs) && elapsedMs >= 0) options.onTiming?.(elapsedMs);
  }
}

/** @param {string} search */
export function timingDebugEnabled(search) {
  return new URLSearchParams(search).get("debug") === "timing";
}

/** @param {number} elapsedMs */
export function formatTiming(elapsedMs) {
  return `鍵の確認処理: ${Math.round(elapsedMs)} ms`;
}
