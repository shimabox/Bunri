import { ApiError } from "./api.js";
import { deriveKey, encodeBase64Url, validateKdf } from "./crypto.js";
import { errorMessage } from "./errors.js";

/**
 * @typedef {import("./crypto.js").KdfParameters} KdfParameters
 * @typedef {{currentDerivedKey: string, kdf: KdfParameters, derivedKey: string}} PasswordChange
 * @typedef {"CURRENT_PASSWORD_REQUIRED" | "PASSWORD_TOO_SHORT" | "PASSWORD_MISMATCH" | "PASSWORD_UNCHANGED"} PasswordChangeInputCode
 */

/** @type {Record<PasswordChangeInputCode, string>} */
const INPUT_MESSAGES = {
  CURRENT_PASSWORD_REQUIRED: "今のパスワードを入力してください。",
  PASSWORD_TOO_SHORT: "新しいパスワードは12文字以上にしてください。",
  PASSWORD_MISMATCH: "確認用のパスワードが一致しません。",
  PASSWORD_UNCHANGED: "新しいパスワードが今のパスワードと同じです。",
};

/**
 * @param {{
 *   currentPassword: string,
 *   newPassword: string,
 *   confirmation: string,
 *   api: {authParams(): Promise<{kdf: KdfParameters}>, changePassword(change: PasswordChange): Promise<unknown>},
 *   derive?: typeof deriveKey,
 *   randomBytes?: (length: number) => Uint8Array,
 * }} options
 */
export async function changePasswordWithPasswords(options) {
  if (options.currentPassword.length === 0) throw new PasswordChangeInputError("CURRENT_PASSWORD_REQUIRED");
  if (Array.from(options.newPassword).length < 12) throw new PasswordChangeInputError("PASSWORD_TOO_SHORT");
  if (options.newPassword !== options.confirmation) throw new PasswordChangeInputError("PASSWORD_MISMATCH");
  if (options.newPassword === options.currentPassword) throw new PasswordChangeInputError("PASSWORD_UNCHANGED");
  const current = (await options.api.authParams()).kdf;
  validateKdf(current);
  const randomBytes = options.randomBytes ?? ((length) => crypto.getRandomValues(new Uint8Array(length)));
  // The request accepts exactly these four keys, and the new salt never reuses the one in effect.
  const kdf = { name: current.name, iterations: current.iterations, salt: encodeBase64Url(randomBytes(16)), dk_len: current.dk_len };
  const derive = options.derive ?? deriveKey;
  let currentDerivedKey = "";
  let derivedKey = "";
  try {
    currentDerivedKey = (await derive(options.currentPassword, current)).derivedKey;
    derivedKey = (await derive(options.newPassword, kdf)).derivedKey;
    return await options.api.changePassword({ currentDerivedKey, kdf, derivedKey });
  } finally {
    currentDerivedKey = "";
    derivedKey = "";
  }
}

export class PasswordChangeInputError extends Error {
  /** @param {PasswordChangeInputCode} code */
  constructor(code) {
    super(code);
    this.name = "PasswordChangeInputError";
    this.code = code;
  }
}

/** @param {unknown} error */
export function passwordChangeErrorMessage(error) {
  if (error instanceof PasswordChangeInputError) return INPUT_MESSAGES[error.code];
  if (error instanceof ApiError && error.code === "INVALID_CREDENTIALS") return "今のパスワードが違います。もう一度入力してください。";
  return errorMessage(error);
}

/**
 * @param {unknown} error
 * @returns {"current" | "new"}
 */
export function passwordChangeFocusField(error) {
  return error instanceof PasswordChangeInputError && error.code !== "CURRENT_PASSWORD_REQUIRED" ? "new" : "current";
}
