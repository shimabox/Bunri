export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  INVALID_OBJECT_PATH: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  ORIGIN_MISMATCH: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  UNSUPPORTED_SCHEMA_MAJOR: 409,
  LENGTH_REQUIRED: 411,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RANGE_NOT_SATISFIABLE: 416,
  INVALID_DOCUMENT: 422,
  CONTENT_MISMATCH: 422,
  UNSUPPORTED_KDF: 422,
  PRECONDITION_REQUIRED: 428,
  LOGIN_THROTTLED: 429,
  RATE_LIMITED: 429,
  AUTH_UNAVAILABLE: 503,
  STORAGE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export function errorResponse(code: ErrorCode, options: { headers?: HeadersInit; message?: string } = {}): Response {
  if (!Object.hasOwn(ERROR_STATUS, code)) throw new TypeError(`Unknown error code: ${String(code)}`);
  const status = ERROR_STATUS[code];
  const headers = new Headers(options.headers);
  if (code === "RANGE_NOT_SATISFIABLE") return new Response(null, { status, headers });
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  const error: Record<string, unknown> = { code, message: options.message ?? defaultMessage(code) };
  if (code === "UNSUPPORTED_SCHEMA_MAJOR") error.supported_schema_major = 1;
  return new Response(JSON.stringify({ error }), { status, headers });
}

export function methodNotAllowed(allow: string[]): Response {
  return errorResponse("METHOD_NOT_ALLOWED", { headers: { Allow: allow.join(", ") } });
}

function defaultMessage(code: ErrorCode): string {
  const messages: Record<ErrorCode, string> = {
    BAD_REQUEST: "リクエストの形式が正しくありません",
    INVALID_OBJECT_PATH: "オブジェクトのパスが正しくありません",
    UNAUTHENTICATED: "認証が必要です",
    INVALID_CREDENTIALS: "認証情報が正しくありません",
    ORIGIN_MISMATCH: "このリクエストの Origin は許可されていません",
    NOT_FOUND: "指定されたリソースが見つかりません",
    METHOD_NOT_ALLOWED: "このメソッドは許可されていません",
    UNSUPPORTED_SCHEMA_MAJOR: "このスキーマのメジャーバージョンには対応していません",
    LENGTH_REQUIRED: "Content-Length が必要です",
    PRECONDITION_FAILED: "更新の事前条件を満たしていません",
    PAYLOAD_TOO_LARGE: "リクエストボディが大きすぎます",
    UNSUPPORTED_MEDIA_TYPE: "このメディアタイプには対応していません",
    RANGE_NOT_SATISFIABLE: "指定されたバイト範囲を満たせません",
    INVALID_DOCUMENT: "文書が正しくありません",
    CONTENT_MISMATCH: "内容がメタデータと一致しません",
    UNSUPPORTED_KDF: "この KDF パラメータには対応していません",
    PRECONDITION_REQUIRED: "条件付き更新ヘッダが必要です",
    LOGIN_THROTTLED: "ログインは一時的に制限されています",
    RATE_LIMITED: "リクエストが多すぎます",
    AUTH_UNAVAILABLE: "認証を利用できません",
    STORAGE_UNAVAILABLE: "ストレージを利用できません",
  };
  return messages[code];
}
