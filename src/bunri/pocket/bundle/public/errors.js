import { ApiError } from "./api.js";

export const MEDIA_ERROR_MESSAGE = "音源を読み込めませんでした。再試行するか曲一覧へ戻ってください。";

/** @param {string} message */
export function clearMediaErrorMessage(message) {
  return message === MEDIA_ERROR_MESSAGE ? "" : message;
}

/** @param {unknown} error */
export function errorMessage(error) {
  if (!(error instanceof ApiError)) return "問題が発生しました。時間をおいてもう一度お試しください。";
  if (error.code === "INVALID_CREDENTIALS") return "パスワードが違います。もう一度入力してください。";
  if (error.code === "LOGIN_THROTTLED" || error.code === "RATE_LIMITED") return "試行が続いたため一時停止しています。表示された時間の後にもう一度お試しください。";
  if (error.status === 409) return "このデータ形式には対応していません。アプリを更新してください。";
  if (error.status === 404) return "必要なデータが見つかりません。再読み込みしてください。";
  if (error.code === "UNSUPPORTED_KDF") return "アプリが古いため変更できません。ページを再読み込みしてください。";
  if (error.status === 422) return "Bunri Pocket の文書が破損しているため読み込めません。";
  if (error.status === 503 || error.code === "NETWORK_ERROR") return "通信できませんでした。接続を確認して再試行してください。";
  return "問題が発生しました。時間をおいてもう一度お試しください。";
}
