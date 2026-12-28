import { deriveKey, validateKdf } from "./crypto.js";

/**
 * @param {{
 *   password: string,
 *   confirmation: string,
 *   kdf: import("./crypto.js").KdfParameters,
 *   complete: (derivedKey: string) => Promise<unknown>,
 *   derive?: typeof deriveKey,
 * }} options
 */
export async function completeSetupWithPassword(options) {
  if (Array.from(options.password).length < 12) throw new SetupInputError("PASSWORD_TOO_SHORT");
  if (options.password !== options.confirmation) throw new SetupInputError("PASSWORD_MISMATCH");
  validateKdf(options.kdf);
  let derivedText = "";
  try {
    const result = await (options.derive ?? deriveKey)(options.password, options.kdf);
    derivedText = result.derivedKey;
    return await options.complete(derivedText);
  } finally {
    derivedText = "";
  }
}

export class SetupInputError extends Error {
  /** @param {"PASSWORD_TOO_SHORT" | "PASSWORD_MISMATCH"} code */
  constructor(code) {
    super(code);
    this.name = "SetupInputError";
    this.code = code;
  }
}
