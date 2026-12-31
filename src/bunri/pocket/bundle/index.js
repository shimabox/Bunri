var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/storage/r2-object-store.ts
var R2_LIST_PAGE_LIMIT = 1e3;
var R2_DELETE_BATCH_LIMIT = 1e3;
var R2ObjectStore = class {
  constructor(bucket) {
    this.bucket = bucket;
  }
  bucket;
  static {
    __name(this, "R2ObjectStore");
  }
  async head(key) {
    const object = await this.bucket.head(key);
    return object === null ? null : metadata(object);
  }
  async get(key, options = {}) {
    const object = await this.bucket.get(key, {
      range: options.range,
      onlyIf: condition(options.onlyIf)
    });
    if (object === null) return null;
    if (!("body" in object)) return { preconditionFailed: true };
    return { ...metadata(object), body: object.body };
  }
  async put(key, body, options = {}) {
    const object = await this.bucket.put(key, body, {
      httpMetadata: options.contentType === void 0 ? void 0 : { contentType: options.contentType },
      customMetadata: options.customMetadata,
      sha256: options.sha256,
      onlyIf: condition(options.onlyIf)
    });
    return object === null ? { preconditionFailed: true } : metadata(object);
  }
  async list(prefix, cursor) {
    const page = await this.bucket.list({ prefix, cursor, limit: R2_LIST_PAGE_LIMIT });
    return page.truncated ? { keys: page.objects.map((object) => object.key), cursor: page.cursor } : { keys: page.objects.map((object) => object.key) };
  }
  async delete(keys) {
    for (let offset = 0; offset < keys.length; offset += R2_DELETE_BATCH_LIMIT) {
      await this.bucket.delete(keys.slice(offset, offset + R2_DELETE_BATCH_LIMIT));
    }
  }
};
function condition(value) {
  if (value === void 0) return void 0;
  return "etagMatches" in value ? { etagMatches: value.etagMatches } : { etagDoesNotMatch: "*" };
}
__name(condition, "condition");
function metadata(object) {
  return {
    key: object.key,
    size: object.size,
    etag: object.etag,
    httpEtag: object.httpEtag,
    contentType: object.httpMetadata?.contentType,
    customMetadata: object.customMetadata ?? {},
    sha256: object.checksums.toJSON().sha256,
    uploaded: object.uploaded
  };
}
__name(metadata, "metadata");

// src/auth/credentials.ts
var encoder = new TextEncoder();
function decodeBase64Url(value, expectedLength) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.includes("=")) throw new Error("Invalid base64url value");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("Invalid base64url value");
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value || expectedLength !== void 0 && bytes.length !== expectedLength) {
    throw new Error("Invalid base64url value");
  }
  return bytes;
}
__name(decodeBase64Url, "decodeBase64Url");
function encodeBase64Url(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
__name(encodeBase64Url, "encodeBase64Url");
async function sha256Utf8(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
__name(sha256Utf8, "sha256Utf8");
async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}
__name(sha256Bytes, "sha256Bytes");
async function hmacSha256(key, value) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = typeof value === "string" ? encoder.encode(value) : value;
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, input));
}
__name(hmacSha256, "hmacSha256");
function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}
__name(constantTimeEqual, "constantTimeEqual");
function hexToBytes(value, expectedLength) {
  if (!new RegExp(`^[0-9a-f]{${expectedLength * 2}}$`).test(value)) throw new Error("Invalid lowercase hexadecimal value");
  return Uint8Array.from({ length: expectedLength }, (_, index) => Number.parseInt(value.slice(index * 2, index * 2 + 2), 16));
}
__name(hexToBytes, "hexToBytes");

// src/protocol/keys.ts
var SONG_ID = /^[0-9a-f]{12}$/;
var TARGET = /^[a-z][a-z0-9_]{0,31}$/;
function isSongId(value) {
  return SONG_ID.test(value);
}
__name(isSongId, "isSongId");
function isTarget(value) {
  return TARGET.test(value) && value !== "original";
}
__name(isTarget, "isTarget");
function mediaKey(songId, asset) {
  if (!isSongId(songId) || /[/\\]|\.\./.test(asset)) return void 0;
  if (asset === "original.mp3") return `tracks/${songId}/${asset}`;
  const match = /^([a-z][a-z0-9_]{0,31})(\.(?:backing|left|right))?\.mp3$/.exec(asset);
  if (!match || !isTarget(match[1])) return void 0;
  return `tracks/${songId}/${asset}`;
}
__name(mediaKey, "mediaKey");
function manifestKey(songId) {
  return isSongId(songId) ? `tracks/${songId}/manifest.json` : void 0;
}
__name(manifestKey, "manifestKey");
function trackPrefix(songId) {
  return isSongId(songId) ? `tracks/${songId}/` : void 0;
}
__name(trackPrefix, "trackPrefix");
var AUTH_KEY = "_system/auth.json";
var THROTTLE_KEY = "_system/login_throttle.json";
var REAUTH_THROTTLE_KEY = "_system/reauth_throttle.json";
var LIBRARY_KEY = "library.json";

// src/storage/object-store.ts
function isPreconditionFailure(value) {
  return typeof value === "object" && value !== null && "preconditionFailed" in value;
}
__name(isPreconditionFailure, "isPreconditionFailure");

// src/protocol/stable-json.ts
function stableJson(value) {
  return `${JSON.stringify(sortValue(value))}
`;
}
__name(stableJson, "stableJson");
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => compareCodePoints(left, right)).map(([key, child]) => [key, sortValue(child)])
    );
  }
  return value;
}
__name(sortValue, "sortValue");
function compareCodePoints(left, right) {
  const a = Array.from(left, (character) => character.codePointAt(0));
  const b = Array.from(right, (character) => character.codePointAt(0));
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}
__name(compareCodePoints, "compareCodePoints");

// src/auth/auth-config.ts
var AuthConfigError = class extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
  kind;
  static {
    __name(this, "AuthConfigError");
  }
};
async function loadAuthConfig(store) {
  return (await loadAuthConfigSnapshot(store)).auth;
}
__name(loadAuthConfig, "loadAuthConfig");
async function readAuthState(store) {
  let result;
  try {
    result = await store.get(AUTH_KEY);
  } catch {
    return { state: "storage-error" };
  }
  if (result === null) return { state: "absent" };
  if (isPreconditionFailure(result)) return { state: "storage-error" };
  try {
    const value = JSON.parse(await new Response(result.body).text());
    return validAuthConfig(value) ? { state: "complete", auth: value, etag: result.etag } : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}
__name(readAuthState, "readAuthState");
async function loadAuthConfigSnapshot(store) {
  const result = await readAuthState(store);
  if (result.state === "complete") return { auth: result.auth, etag: result.etag };
  throw new AuthConfigError(result.state === "storage-error" ? "STORAGE_UNAVAILABLE" : "AUTH_UNAVAILABLE");
}
__name(loadAuthConfigSnapshot, "loadAuthConfigSnapshot");
async function updateAuthConfig(store, update) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapshot = await loadAuthConfigSnapshot(store);
    const desired = await update(snapshot.auth);
    if (desired.action === "done") return desired.value;
    if (!validAuthConfig(desired.auth)) throw new AuthConfigError("AUTH_UNAVAILABLE");
    let result;
    try {
      result = await store.put(AUTH_KEY, stableJson(desired.auth), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { etagMatches: snapshot.etag }
      });
    } catch {
      throw new AuthConfigError("STORAGE_UNAVAILABLE");
    }
    if (!isPreconditionFailure(result)) return desired.value;
  }
  throw new AuthConfigError("STORAGE_UNAVAILABLE");
}
__name(updateAuthConfig, "updateAuthConfig");
function nextSessionGeneration(auth) {
  if (auth.session_generation === Number.MAX_SAFE_INTEGER) throw new AuthConfigError("AUTH_UNAVAILABLE");
  return auth.session_generation + 1;
}
__name(nextSessionGeneration, "nextSessionGeneration");
function validAuthConfig(value) {
  if (!record(value) || value.schema_version !== 1 || value.setup_complete !== true || !Number.isSafeInteger(value.session_generation) || value.session_generation <= 0) return false;
  if (!record(value.kdf) || value.kdf.name !== "PBKDF2-HMAC-SHA256" || value.kdf.iterations !== 6e5 || value.kdf.dk_len !== 32) return false;
  if (!record(value.password_mac) || value.password_mac.algorithm !== "HMAC-SHA256") return false;
  if (!record(value.upload_token_hash) || value.upload_token_hash.algorithm !== "SHA-256") return false;
  try {
    decodeBase64Url(value.kdf.salt);
    if (decodeBase64Url(value.kdf.salt).length < 16) return false;
    decodeBase64Url(value.password_mac.digest, 32);
    decodeBase64Url(value.upload_token_hash.digest, 32);
  } catch {
    return false;
  }
  return true;
}
__name(validAuthConfig, "validAuthConfig");
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(record, "record");

// src/auth/session.ts
var encoder2 = new TextEncoder();
var SESSION_SECONDS = 2592e3;
var SESSION_COOKIE = "bp_session";
async function createSession(generation, keyText, now = Math.floor(Date.now() / 1e3)) {
  const payload = { generation, issued_at: now, expires_at: now + SESSION_SECONDS };
  const encoded = encodeBase64Url(encoder2.encode(JSON.stringify(payload)));
  const input = `v1.${encoded}`;
  const signature = encodeBase64Url(await hmacSha256(decodeBase64Url(keyText, 32), input));
  return `${input}.${signature}`;
}
__name(createSession, "createSession");
async function verifySession(cookieHeader, auth, keyText, now = Math.floor(Date.now() / 1e3)) {
  const value = cookieHeader?.split(/;\s*/).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (value === void 0) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  try {
    const signature = decodeBase64Url(parts[2], 32);
    const expected = await hmacSha256(decodeBase64Url(keyText, 32), `${parts[0]}.${parts[1]}`);
    if (!constantTimeEqual(signature, expected)) return false;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
    return Number.isInteger(payload.generation) && payload.generation === auth.session_generation && Number.isInteger(payload.issued_at) && Number.isInteger(payload.expires_at) && payload.issued_at <= now && payload.expires_at > now && payload.expires_at - payload.issued_at === SESSION_SECONDS;
  } catch {
    return false;
  }
}
__name(verifySession, "verifySession");
function sessionCookie(value) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`;
}
__name(sessionCookie, "sessionCookie");
function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}
__name(clearSessionCookie, "clearSessionCookie");

// src/http/errors.ts
var ERROR_STATUS = {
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
  STORAGE_UNAVAILABLE: 503
};
function errorResponse(code, options = {}) {
  if (!Object.hasOwn(ERROR_STATUS, code)) throw new TypeError(`Unknown error code: ${String(code)}`);
  const status = ERROR_STATUS[code];
  const headers = new Headers(options.headers);
  if (code === "RANGE_NOT_SATISFIABLE") return new Response(null, { status, headers });
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  const error = { code, message: options.message ?? defaultMessage(code) };
  if (code === "UNSUPPORTED_SCHEMA_MAJOR") error.supported_schema_major = 1;
  return new Response(JSON.stringify({ error }), { status, headers });
}
__name(errorResponse, "errorResponse");
function methodNotAllowed(allow) {
  return errorResponse("METHOD_NOT_ALLOWED", { headers: { Allow: allow.join(", ") } });
}
__name(methodNotAllowed, "methodNotAllowed");
function defaultMessage(code) {
  const messages = {
    BAD_REQUEST: "\u30EA\u30AF\u30A8\u30B9\u30C8\u306E\u5F62\u5F0F\u304C\u6B63\u3057\u304F\u3042\u308A\u307E\u305B\u3093",
    INVALID_OBJECT_PATH: "\u30AA\u30D6\u30B8\u30A7\u30AF\u30C8\u306E\u30D1\u30B9\u304C\u6B63\u3057\u304F\u3042\u308A\u307E\u305B\u3093",
    UNAUTHENTICATED: "\u8A8D\u8A3C\u304C\u5FC5\u8981\u3067\u3059",
    INVALID_CREDENTIALS: "\u8A8D\u8A3C\u60C5\u5831\u304C\u6B63\u3057\u304F\u3042\u308A\u307E\u305B\u3093",
    ORIGIN_MISMATCH: "\u3053\u306E\u30EA\u30AF\u30A8\u30B9\u30C8\u306E Origin \u306F\u8A31\u53EF\u3055\u308C\u3066\u3044\u307E\u305B\u3093",
    NOT_FOUND: "\u6307\u5B9A\u3055\u308C\u305F\u30EA\u30BD\u30FC\u30B9\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093",
    METHOD_NOT_ALLOWED: "\u3053\u306E\u30E1\u30BD\u30C3\u30C9\u306F\u8A31\u53EF\u3055\u308C\u3066\u3044\u307E\u305B\u3093",
    UNSUPPORTED_SCHEMA_MAJOR: "\u3053\u306E\u30B9\u30AD\u30FC\u30DE\u306E\u30E1\u30B8\u30E3\u30FC\u30D0\u30FC\u30B8\u30E7\u30F3\u306B\u306F\u5BFE\u5FDC\u3057\u3066\u3044\u307E\u305B\u3093",
    LENGTH_REQUIRED: "Content-Length \u304C\u5FC5\u8981\u3067\u3059",
    PRECONDITION_FAILED: "\u66F4\u65B0\u306E\u4E8B\u524D\u6761\u4EF6\u3092\u6E80\u305F\u3057\u3066\u3044\u307E\u305B\u3093",
    PAYLOAD_TOO_LARGE: "\u30EA\u30AF\u30A8\u30B9\u30C8\u30DC\u30C7\u30A3\u304C\u5927\u304D\u3059\u304E\u307E\u3059",
    UNSUPPORTED_MEDIA_TYPE: "\u3053\u306E\u30E1\u30C7\u30A3\u30A2\u30BF\u30A4\u30D7\u306B\u306F\u5BFE\u5FDC\u3057\u3066\u3044\u307E\u305B\u3093",
    RANGE_NOT_SATISFIABLE: "\u6307\u5B9A\u3055\u308C\u305F\u30D0\u30A4\u30C8\u7BC4\u56F2\u3092\u6E80\u305F\u305B\u307E\u305B\u3093",
    INVALID_DOCUMENT: "\u6587\u66F8\u304C\u6B63\u3057\u304F\u3042\u308A\u307E\u305B\u3093",
    CONTENT_MISMATCH: "\u5185\u5BB9\u304C\u30E1\u30BF\u30C7\u30FC\u30BF\u3068\u4E00\u81F4\u3057\u307E\u305B\u3093",
    UNSUPPORTED_KDF: "\u3053\u306E KDF \u30D1\u30E9\u30E1\u30FC\u30BF\u306B\u306F\u5BFE\u5FDC\u3057\u3066\u3044\u307E\u305B\u3093",
    PRECONDITION_REQUIRED: "\u6761\u4EF6\u4ED8\u304D\u66F4\u65B0\u30D8\u30C3\u30C0\u304C\u5FC5\u8981\u3067\u3059",
    LOGIN_THROTTLED: "\u30ED\u30B0\u30A4\u30F3\u306F\u4E00\u6642\u7684\u306B\u5236\u9650\u3055\u308C\u3066\u3044\u307E\u3059",
    RATE_LIMITED: "\u30EA\u30AF\u30A8\u30B9\u30C8\u304C\u591A\u3059\u304E\u307E\u3059",
    AUTH_UNAVAILABLE: "\u8A8D\u8A3C\u3092\u5229\u7528\u3067\u304D\u307E\u305B\u3093",
    STORAGE_UNAVAILABLE: "\u30B9\u30C8\u30EC\u30FC\u30B8\u3092\u5229\u7528\u3067\u304D\u307E\u305B\u3093"
  };
  return messages[code];
}
__name(defaultMessage, "defaultMessage");

// src/auth/throttle.ts
var ThrottleError = class extends Error {
  static {
    __name(this, "ThrottleError");
  }
};
var ThrottleReservationConflict = class extends Error {
  static {
    __name(this, "ThrottleReservationConflict");
  }
};
var ThrottleCommitConflict = class extends Error {
  static {
    __name(this, "ThrottleCommitConflict");
  }
};
function backoffSeconds(failures) {
  return Math.min(60, 2 ** Math.max(0, failures - 1));
}
__name(backoffSeconds, "backoffSeconds");
async function readThrottle(store, key = THROTTLE_KEY) {
  const stored = await readStoredThrottle(store, key);
  if (stored === null) throw new ThrottleError();
  return stored;
}
__name(readThrottle, "readThrottle");
async function readThrottleOrInitial(store, key, now) {
  return await readStoredThrottle(store, key) ?? { state: initialThrottle(now.toISOString()), etag: null };
}
__name(readThrottleOrInitial, "readThrottleOrInitial");
async function readStoredThrottle(store, key) {
  let result;
  try {
    result = await store.get(key);
  } catch {
    throw new ThrottleError();
  }
  if (result === null) return null;
  if (isPreconditionFailure(result)) throw new ThrottleError();
  try {
    const state = JSON.parse(await new Response(result.body).text());
    if (!validThrottle(state)) throw new Error();
    return { state, etag: result.etag };
  } catch {
    throw new ThrottleError();
  }
}
__name(readStoredThrottle, "readStoredThrottle");
async function ensureSetupThrottle(store, now) {
  let existing;
  try {
    existing = await store.get(THROTTLE_KEY);
  } catch {
    throw new ThrottleError();
  }
  if (isPreconditionFailure(existing)) throw new ThrottleError();
  if (existing === null) {
    try {
      await store.put(THROTTLE_KEY, stableJson(initialThrottle(now.toISOString())), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { doesNotExist: true }
      });
    } catch {
      throw new ThrottleError();
    }
  }
  return readThrottle(store);
}
__name(ensureSetupThrottle, "ensureSetupThrottle");
function retryAfter(state, nowMs) {
  if (state.not_before === null) return void 0;
  const remaining = Date.parse(state.not_before) - nowMs;
  return remaining > 0 ? Math.max(1, Math.ceil(remaining / 1e3)) : void 0;
}
__name(retryAfter, "retryAfter");
async function reserveAttempt(store, current, nowMs, key = THROTTLE_KEY) {
  const failures = effectiveFailures(current.state, nowMs);
  const state = {
    version: current.state.version,
    failures,
    not_before: new Date(nowMs + backoffSeconds(failures + 1) * 1e3).toISOString(),
    updated_at: nextUpdatedAt(current.state, nowMs)
  };
  let result;
  try {
    result = await store.put(key, stableJson(state), {
      contentType: "application/json; charset=utf-8",
      onlyIf: current.etag === null ? { doesNotExist: true } : { etagMatches: current.etag }
    });
  } catch {
    throw new ThrottleError();
  }
  if (isPreconditionFailure(result)) throw new ThrottleReservationConflict();
  return { key, state, etag: result.etag, nowMs };
}
__name(reserveAttempt, "reserveAttempt");
async function commitReservedAttempt(store, success, reservation) {
  const desired = {
    version: reservation.state.version,
    failures: success ? 0 : reservation.state.failures + 1,
    not_before: success ? null : reservation.state.not_before,
    updated_at: nextUpdatedAt(reservation.state, Date.now())
  };
  let result;
  try {
    result = await store.put(reservation.key, stableJson(desired), {
      contentType: "application/json; charset=utf-8",
      onlyIf: { etagMatches: reservation.etag }
    });
  } catch {
    throw new ThrottleError();
  }
  if (isPreconditionFailure(result)) throw new ThrottleCommitConflict();
}
__name(commitReservedAttempt, "commitReservedAttempt");
function effectiveFailures(state, nowMs) {
  return nowMs - Date.parse(state.updated_at) >= 15 * 60 * 1e3 ? 0 : state.failures;
}
__name(effectiveFailures, "effectiveFailures");
function nextUpdatedAt(previous, nowMs) {
  return new Date(Math.max(nowMs, Date.parse(previous.updated_at) + 1)).toISOString();
}
__name(nextUpdatedAt, "nextUpdatedAt");
function initialThrottle(updatedAt) {
  return { failures: 0, not_before: null, updated_at: updatedAt, version: 1 };
}
__name(initialThrottle, "initialThrottle");
function validThrottle(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value;
  return Number.isInteger(state.version) && state.version > 0 && Number.isInteger(state.failures) && state.failures >= 0 && (state.not_before === null || typeof state.not_before === "string" && utcTimestamp(state.not_before)) && typeof state.updated_at === "string" && utcTimestamp(state.updated_at);
}
__name(validThrottle, "validThrottle");
function utcTimestamp(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && !Number.isNaN(Date.parse(value));
}
__name(utcTimestamp, "utcTimestamp");

// src/auth/password-proof.ts
var PASSWORD_PROOF_BODY_LIMIT = 4096;
var PASSWORD_RATE_LIMIT_KEY = "api-v1-session";
var LOGIN_LANE = {
  rateLimitKey: PASSWORD_RATE_LIMIT_KEY,
  throttleKey: THROTTLE_KEY,
  createsThrottle: false
};
var REAUTH_LANE = {
  rateLimitKey: "api-v1-reauth",
  throttleKey: REAUTH_THROTTLE_KEY,
  createsThrottle: true
};
async function verifyPasswordProof(request, env, store, auth, lane) {
  const preconditions = await checkPasswordProofPreconditions(request, env, store, lane);
  if (preconditions instanceof Response) return preconditions;
  let derived;
  try {
    const bytes = await readBoundedJson(request.body, PASSWORD_PROOF_BODY_LIMIT);
    if (bytes === null) return errorResponse("PAYLOAD_TOO_LARGE");
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (!record2(body) || Object.keys(body).length !== 1 || typeof body.derived_key !== "string") return errorResponse("BAD_REQUEST");
    derived = decodeBase64Url(body.derived_key, 32);
  } catch {
    return errorResponse("BAD_REQUEST");
  }
  try {
    return await concludePasswordProof(env, store, auth, derived, preconditions);
  } finally {
    derived.fill(0);
  }
}
__name(verifyPasswordProof, "verifyPasswordProof");
async function checkPasswordProofPreconditions(request, env, store, lane) {
  try {
    const result = await env.LOGIN_RATE_LIMITER.limit({ key: lane.rateLimitKey });
    if (!result.success) return errorResponse("RATE_LIMITED", { headers: { "Retry-After": "10" } });
  } catch (error) {
    console.warn("password \u691C\u8A3C\u306E rate limiter \u3092\u5229\u7528\u3067\u304D\u306A\u3044\u305F\u3081\u3001storage throttle \u3067\u51E6\u7406\u3092\u7D9A\u884C\u3057\u307E\u3059", error instanceof Error ? error.name : "\u4E0D\u660E");
  }
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("Content-Length");
  if (declared === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(declared) || Number(declared) <= 0 || !Number.isSafeInteger(Number(declared))) return errorResponse("BAD_REQUEST");
  if (Number(declared) > PASSWORD_PROOF_BODY_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  let throttle;
  try {
    throttle = lane.createsThrottle ? await readThrottleOrInitial(store, lane.throttleKey, /* @__PURE__ */ new Date()) : await readThrottle(store, lane.throttleKey);
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  const wait = retryAfter(throttle.state, Date.now());
  if (wait !== void 0) return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
  return { lane, throttle };
}
__name(checkPasswordProofPreconditions, "checkPasswordProofPreconditions");
async function concludePasswordProof(env, store, auth, derived, { lane, throttle }) {
  const nowMs = Date.now();
  let reservation;
  try {
    reservation = await reserveAttempt(store, throttle, nowMs, lane.throttleKey);
  } catch (error) {
    if (error instanceof ThrottleReservationConflict) return reservationConflictResponse(store, lane);
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  let mac;
  let valid = false;
  try {
    mac = await hmacSha256(decodeBase64Url(env.PASSWORD_PEPPER), derived);
    valid = constantTimeEqual(mac, decodeBase64Url(auth.password_mac.digest, 32));
  } catch {
    mac?.fill(0);
    return errorResponse("AUTH_UNAVAILABLE");
  }
  try {
    await commitReservedAttempt(store, valid, reservation);
  } catch {
    mac.fill(0);
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  if (valid) return { mac };
  mac.fill(0);
  return errorResponse("INVALID_CREDENTIALS");
}
__name(concludePasswordProof, "concludePasswordProof");
async function reservationConflictResponse(store, lane) {
  let wait = 1;
  try {
    wait = retryAfter((await readThrottle(store, lane.throttleKey)).state, Date.now()) ?? 1;
  } catch {
  }
  return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
}
__name(reservationConflictResponse, "reservationConflictResponse");
async function readBoundedJson(body, limit) {
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit + 1 - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
        }
        return null;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
__name(readBoundedJson, "readBoundedJson");
function record2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(record2, "record");

// src/http/origin.ts
function isSameOrigin(request, required) {
  const origin = request.headers.get("Origin");
  if (origin === null) return !required;
  try {
    return new URL(origin).origin === new URL(request.url).origin && new URL(origin).href === `${new URL(origin).origin}/`;
  } catch {
    return false;
  }
}
__name(isSameOrigin, "isSameOrigin");

// src/routes/auth.ts
async function authParams(store) {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  return json({ schema_version: 1, kdf: auth.kdf });
}
__name(authParams, "authParams");
async function login(request, env, store) {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  const proof = await verifyPasswordProof(request, env, store, auth, LOGIN_LANE);
  if (proof instanceof Response) return proof;
  proof.mac.fill(0);
  try {
    const cookie = await createSession(auth.session_generation, env.SESSION_HMAC_KEY);
    return new Response(null, { status: 204, headers: { "Set-Cookie": sessionCookie(cookie), "Cache-Control": "no-store" } });
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  }
}
__name(login, "login");
async function logout(request, env, store) {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  const headers = { "Set-Cookie": clearSessionCookie(), "Cache-Control": "no-store" };
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH", { headers });
  let valid = false;
  try {
    valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  }
  return valid ? new Response(null, { status: 204, headers }) : errorResponse("UNAUTHENTICATED", { headers });
}
__name(logout, "logout");
async function requireSession(request, env, store) {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  try {
    if (await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY)) return auth;
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  }
  return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
}
__name(requireSession, "requireSession");
async function requireUpload(request, env, store) {
  const auth = await authOrResponse(store);
  if (auth instanceof Response) return auth;
  if (!isSameOrigin(request, false)) return errorResponse("ORIGIN_MISMATCH");
  return await uploadTokenMatches(request, auth) ? auth : errorResponse("UNAUTHENTICATED");
}
__name(requireUpload, "requireUpload");
async function uploadTokenMatches(request, auth) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.get("Authorization") ?? "");
  if (match === null) return false;
  try {
    const actual = await sha256Utf8(match[1]);
    return constantTimeEqual(actual, decodeBase64Url(auth.upload_token_hash.digest, 32));
  } catch {
    return false;
  }
}
__name(uploadTokenMatches, "uploadTokenMatches");
async function authOrResponse(store) {
  try {
    return await loadAuthConfig(store);
  } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  }
}
__name(authOrResponse, "authOrResponse");
function json(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
__name(json, "json");

// src/protocol/validate.ts
var SONG_ID2 = /^[0-9a-f]{12}$/;
var SHA1 = /^[0-9a-f]{40}$/;
var SHA256 = /^[0-9a-f]{64}$/;
var TARGET2 = /^[a-z][a-z0-9_]{0,31}$/;
var STEM_ROLES = ["target", "backing", "left", "right"];
var PAN_SPLITS = ["left_right", "single"];
var UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
function classifySchemaVersion(value) {
  if (typeof value !== "string" || !/^\d+\.\d+$/.test(value)) return "INVALID_DOCUMENT";
  return value.startsWith("1.") ? void 0 : "UNSUPPORTED_SCHEMA_MAJOR";
}
__name(classifySchemaVersion, "classifySchemaVersion");
function validateManifest(value, routeSongId) {
  const issues = [];
  if (!isRecord(value)) return invalid(["document must be an object"]);
  const versionCode = classifySchemaVersion(value.schema_version);
  if (versionCode) return { ok: false, code: versionCode, issues: ["unsupported or malformed schema_version"] };
  stringMatch(value.song_id, SONG_ID2, "song_id", issues);
  nonEmpty(value.title, "title", issues);
  utc(value.updated_at, "updated_at", issues);
  if (routeSongId !== void 0 && value.song_id !== routeSongId) issues.push("route song id differs from document");
  if (!isRecord(value.source)) {
    issues.push("source must be an object");
  } else {
    if (value.source.algorithm !== "sha1") issues.push("source.algorithm must be sha1");
    stringMatch(value.source.digest, SHA1, "source.digest", issues);
    stringMatch(value.source.cache_key, SONG_ID2, "source.cache_key", issues);
    if (typeof value.song_id === "string" && typeof value.source.digest === "string" && typeof value.source.cache_key === "string" && (value.source.cache_key !== value.song_id || value.source.digest.slice(0, 12) !== value.song_id)) {
      issues.push("source identity fields disagree");
    }
  }
  if (value.original !== null) validateAsset(value.original, "original.mp3", "original", issues);
  if (!Array.isArray(value.instruments)) {
    issues.push("instruments must be an array");
  } else {
    const targets = /* @__PURE__ */ new Set();
    for (const [index, candidate] of value.instruments.entries()) {
      if (!isRecord(candidate)) {
        issues.push(`instruments[${index}] must be an object`);
        continue;
      }
      const target = candidate.target;
      if (typeof target !== "string" || !TARGET2.test(target) || target === "original") {
        issues.push(`instruments[${index}].target is invalid`);
      } else if (targets.has(target)) {
        issues.push(`target ${target} is duplicated`);
      } else {
        targets.add(target);
      }
      nonEmpty(candidate.label, `instruments[${index}].label`, issues);
      const hasPanSplit = Object.hasOwn(candidate, "pan_split");
      if (hasPanSplit && !PAN_SPLITS.includes(candidate.pan_split)) {
        issues.push(`instruments[${index}].pan_split is invalid`);
      }
      if (!Array.isArray(candidate.stems) || candidate.stems.length !== 2 && candidate.stems.length !== 4) {
        issues.push(`instruments[${index}].stems must contain target and backing, optionally with left and right`);
        continue;
      }
      const roles = /* @__PURE__ */ new Set();
      let duplicated = false;
      for (const stem of candidate.stems) {
        if (!isRecord(stem) || !STEM_ROLES.includes(stem.role)) {
          issues.push(`instruments[${index}] has an invalid stem role`);
          continue;
        }
        const role = stem.role;
        if (roles.has(role)) duplicated = true;
        roles.add(role);
        validateAsset(stem, stemPath(target, role), `instruments[${index}].${role}`, issues);
      }
      if (duplicated || roles.size !== candidate.stems.length || !roles.has("target") || !roles.has("backing")) {
        issues.push(`instruments[${index}] must have each stem role exactly once`);
      }
      if ((roles.has("left") || roles.has("right")) && candidate.pan_split !== "left_right") {
        issues.push(`instruments[${index}] may have left and right stems only when pan_split is left_right`);
      }
    }
  }
  return issues.length === 0 ? { ok: true, value } : invalid(issues);
}
__name(validateManifest, "validateManifest");
function validateLibrary(value) {
  const issues = [];
  if (!isRecord(value)) return invalid(["document must be an object"]);
  const versionCode = classifySchemaVersion(value.schema_version);
  if (versionCode) return { ok: false, code: versionCode, issues: ["unsupported or malformed schema_version"] };
  utc(value.updated_at, "updated_at", issues);
  if (!Array.isArray(value.songs)) {
    issues.push("songs must be an array");
  } else {
    const songIds = /* @__PURE__ */ new Set();
    for (const [index, song] of value.songs.entries()) {
      if (!isRecord(song)) {
        issues.push(`songs[${index}] must be an object`);
        continue;
      }
      stringMatch(song.song_id, SONG_ID2, `songs[${index}].song_id`, issues);
      if (typeof song.song_id === "string") {
        if (songIds.has(song.song_id)) issues.push(`song ${song.song_id} is duplicated`);
        songIds.add(song.song_id);
        if (song.manifest !== `tracks/${song.song_id}/manifest.json`) issues.push(`songs[${index}].manifest is inconsistent`);
      }
      nonEmpty(song.title, `songs[${index}].title`, issues);
      if (typeof song.has_original !== "boolean") issues.push(`songs[${index}].has_original must be boolean`);
      utc(song.updated_at, `songs[${index}].updated_at`, issues);
      if (!Array.isArray(song.instruments)) {
        issues.push(`songs[${index}].instruments must be an array`);
      } else {
        const targets = /* @__PURE__ */ new Set();
        for (const instrument of song.instruments) {
          if (!isRecord(instrument) || typeof instrument.target !== "string" || !TARGET2.test(instrument.target) || instrument.target === "original") {
            issues.push(`songs[${index}] has invalid instrument`);
            continue;
          }
          if (targets.has(instrument.target)) issues.push(`songs[${index}] has duplicate target`);
          targets.add(instrument.target);
          nonEmpty(instrument.label, `songs[${index}].instrument.label`, issues);
        }
      }
    }
  }
  return issues.length === 0 ? { ok: true, value } : invalid(issues);
}
__name(validateLibrary, "validateLibrary");
function stemPath(target, role) {
  return role === "target" ? `${target}.mp3` : `${target}.${role}.mp3`;
}
__name(stemPath, "stemPath");
function validateAsset(value, expectedPath, label, issues) {
  if (!isRecord(value)) {
    issues.push(`${label} must be an object or null`);
    return;
  }
  if (value.path !== expectedPath || typeof value.path !== "string" || /[/\\]|\.\./.test(value.path)) issues.push(`${label}.path is invalid`);
  if (value.content_type !== "audio/mpeg") issues.push(`${label}.content_type is invalid`);
  if (!Number.isInteger(value.bytes) || value.bytes <= 0) issues.push(`${label}.bytes must be positive`);
  stringMatch(value.sha256, SHA256, `${label}.sha256`, issues);
}
__name(validateAsset, "validateAsset");
function stringMatch(value, pattern, label, issues) {
  if (typeof value !== "string" || !pattern.test(value)) issues.push(`${label} is invalid`);
}
__name(stringMatch, "stringMatch");
function nonEmpty(value, label, issues) {
  if (typeof value !== "string" || value.length === 0) issues.push(`${label} must be a non-empty string`);
}
__name(nonEmpty, "nonEmpty");
function utc(value, label, issues) {
  if (typeof value !== "string" || !UTC.test(value) || Number.isNaN(Date.parse(value))) issues.push(`${label} must be RFC3339 UTC`);
}
__name(utc, "utc");
function invalid(issues) {
  return { ok: false, code: "INVALID_DOCUMENT", issues };
}
__name(invalid, "invalid");
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(isRecord, "isRecord");

// package.json
var version = "0.7.4";

// src/version.ts
var APP_VERSION = version;

// src/routes/upload.ts
var MEDIA_LIMIT = 94371840;
var JSON_LIMIT = 1048576;
async function capabilities(request, env, store) {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  return json2({
    api: { major: 1 },
    schemas: { manifest: { major: 1, latest: "1.1" }, library: { major: 1, latest: "1.0" } },
    limits: { media_bytes: MEDIA_LIMIT, json_bytes: JSON_LIMIT },
    media: { content_types: ["audio/mpeg"], hash: "SHA-256", conditional_json_put: true },
    features: { pan_split: true, password_reset: true },
    app: { version: APP_VERSION }
  });
}
__name(capabilities, "capabilities");
async function uploadMedia(request, env, store, songId, asset) {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  const key = mediaKey(songId, asset);
  if (key === void 0) return errorResponse("INVALID_OBJECT_PATH");
  if (request.method === "HEAD") {
    try {
      const object = await store.head(key);
      return object === null ? errorResponse("NOT_FOUND") : mediaMetadata(object);
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
  }
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) <= 0) return errorResponse("BAD_REQUEST");
  const length = Number(lengthHeader);
  if (!Number.isSafeInteger(length)) return errorResponse("BAD_REQUEST");
  if (length > MEDIA_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  if (request.headers.get("Content-Type") !== "audio/mpeg") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const digest = request.headers.get("X-Bunri-Content-SHA256");
  let checksum;
  try {
    checksum = hexToBytes(digest ?? "", 32);
  } catch {
    return errorResponse("BAD_REQUEST");
  }
  if (request.body === null) return errorResponse("BAD_REQUEST");
  let existed;
  try {
    existed = await store.head(key);
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  const fixedLength = new FixedLengthStream(length);
  const pipeAbort = new AbortController();
  const pipe = request.body.pipeTo(fixedLength.writable, { signal: pipeAbort.signal });
  const put = Promise.resolve().then(() => store.put(key, fixedLength.readable, {
    contentType: "audio/mpeg",
    customMetadata: { sha256: digest, size: String(length) },
    sha256: checksum
  }));
  void put.catch(() => pipeAbort.abort());
  const [pipeResult, putResult] = await Promise.allSettled([pipe, put]);
  const failures = [pipeResult, putResult].filter((result) => result.status === "rejected");
  if (failures.some((result) => isFixedLengthMismatch(result.reason))) return errorResponse("CONTENT_MISMATCH");
  if (putResult.status === "rejected") return errorResponse(isChecksumMismatch(putResult.reason) ? "CONTENT_MISMATCH" : "STORAGE_UNAVAILABLE");
  if (pipeResult.status === "rejected") return errorResponse("STORAGE_UNAVAILABLE");
  const stored = putResult.value;
  if (isPreconditionFailure(stored)) return errorResponse("PRECONDITION_FAILED");
  if (stored.size !== length || stored.customMetadata.sha256 !== digest || stored.customMetadata.size !== String(length)) return errorResponse("STORAGE_UNAVAILABLE");
  return mediaUploadMetadata(stored, existed === null ? 201 : 200);
}
__name(uploadMedia, "uploadMedia");
function isFixedLengthMismatch(error) {
  return error instanceof Error && (error.message.includes("FixedLengthStream did not see all expected bytes before close()") || error.message.includes("Attempt to write too many bytes through a FixedLengthStream"));
}
__name(isFixedLengthMismatch, "isFixedLengthMismatch");
function isChecksumMismatch(error) {
  return error instanceof Error && (error.message.includes("The SHA-256 checksum you specified did not match what we received") || error.message === "checksum mismatch");
}
__name(isChecksumMismatch, "isChecksumMismatch");
async function uploadJson(request, env, store, kind, songId) {
  const auth = await requireUpload(request, env, store);
  if (auth instanceof Response) return auth;
  const key = kind === "library" ? LIBRARY_KEY : manifestKey(songId ?? "");
  if (key === void 0) return errorResponse("INVALID_OBJECT_PATH");
  let current;
  try {
    current = await store.head(key);
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  if (request.method === "HEAD") return current === null ? errorResponse("NOT_FOUND") : jsonMetadata(current);
  if (request.method === "GET") {
    try {
      const object = await store.get(key);
      if (object === null) return errorResponse("NOT_FOUND");
      if (isPreconditionFailure(object)) return errorResponse("PRECONDITION_FAILED");
      return new Response(object.body, { headers: readJsonHeaders(object) });
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
  }
  const length = contentLength(request, JSON_LIMIT);
  if (length instanceof Response) return length;
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const ifMatch = request.headers.get("If-Match");
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifMatch !== null && ifNoneMatch !== null) return errorResponse("PRECONDITION_FAILED");
  if (ifMatch === null && ifNoneMatch === null) return errorResponse("PRECONDITION_REQUIRED");
  if (ifMatch !== null && (!/^"[^"\r\n]+"$/.test(ifMatch) || ifMatch.startsWith("W/"))) return errorResponse("BAD_REQUEST");
  if (ifNoneMatch !== null && ifNoneMatch !== "*") return errorResponse("BAD_REQUEST");
  if (current === null && ifMatch !== null || current !== null && ifNoneMatch !== null) return errorResponse("PRECONDITION_FAILED");
  let text;
  try {
    text = await request.text();
    if (new TextEncoder().encode(text).length > JSON_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  } catch {
    return errorResponse("BAD_REQUEST");
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return errorResponse("BAD_REQUEST");
  }
  const validation = kind === "library" ? validateLibrary(value) : validateManifest(value, songId);
  if (!validation.ok) return errorResponse(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
  const condition2 = current === null ? { doesNotExist: true } : { etagMatches: current.etag };
  if (current !== null && ifMatch !== current.httpEtag) return errorResponse("PRECONDITION_FAILED");
  try {
    const stored = await store.put(key, stableJson(value), { contentType: "application/json; charset=utf-8", onlyIf: condition2 });
    if (isPreconditionFailure(stored)) return errorResponse("PRECONDITION_FAILED");
    return jsonMetadata(stored, current === null ? 201 : 200);
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
}
__name(uploadJson, "uploadJson");
function contentLength(request, limit) {
  const value = request.headers.get("Content-Length");
  if (value === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) return errorResponse("BAD_REQUEST");
  return Number(value) > limit ? errorResponse("PAYLOAD_TOO_LARGE") : Number(value);
}
__name(contentLength, "contentLength");
function json2(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
__name(json2, "json");
function mediaMetadata(object, status = 200) {
  const headers = new Headers({ "Content-Length": String(object.size), "Content-Type": "audio/mpeg", ETag: object.httpEtag, "Cache-Control": "no-store" });
  if (/^[0-9a-f]{64}$/.test(object.customMetadata.sha256 ?? "") && object.customMetadata.size === String(object.size)) headers.set("X-Bunri-Content-SHA256", object.customMetadata.sha256);
  return new Response(null, { status, headers });
}
__name(mediaMetadata, "mediaMetadata");
function mediaUploadMetadata(object, status) {
  const headers = new Headers({ "Content-Length": "0", ETag: object.httpEtag, "Cache-Control": "no-store" });
  if (/^[0-9a-f]{64}$/.test(object.customMetadata.sha256 ?? "") && object.customMetadata.size === String(object.size)) headers.set("X-Bunri-Content-SHA256", object.customMetadata.sha256);
  return new Response(null, { status, headers });
}
__name(mediaUploadMetadata, "mediaUploadMetadata");
function jsonMetadata(object, status = 200) {
  return new Response(null, { status, headers: readJsonHeaders(object) });
}
__name(jsonMetadata, "jsonMetadata");
function readJsonHeaders(object) {
  return new Headers({ "Content-Type": "application/json; charset=utf-8", "Content-Length": String(object.size), ETag: object.httpEtag, "Cache-Control": "private, max-age=0, must-revalidate" });
}
__name(readJsonHeaders, "readJsonHeaders");

// src/routes/read.ts
async function readDocument(request, env, store, kind, songId) {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  const key = kind === "library" ? LIBRARY_KEY : manifestKey(songId ?? "");
  if (key === void 0) return errorResponse("INVALID_OBJECT_PATH");
  try {
    const object = await store.get(key);
    if (object === null) return errorResponse("NOT_FOUND");
    if (isPreconditionFailure(object)) return errorResponse("STORAGE_UNAVAILABLE");
    let value;
    try {
      value = JSON.parse(await new Response(object.body).text());
    } catch {
      return errorResponse("INVALID_DOCUMENT");
    }
    const validation = kind === "library" ? validateLibrary(value) : validateManifest(value, songId);
    if (!validation.ok) return errorResponse(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
    const body = stableJson(value);
    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(new TextEncoder().encode(body).length),
        ETag: object.httpEtag,
        "Cache-Control": "private, max-age=0, must-revalidate"
      }
    });
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
}
__name(readDocument, "readDocument");

// src/http/range.ts
function parseRange(value, total) {
  if (!/^bytes=\d*-\d*$/.test(value) || value.includes(",")) return void 0;
  const [startText, endText] = value.slice(6).split("-");
  if (startText === "") {
    if (!/^\d+$/.test(endText)) return void 0;
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total <= 0) return void 0;
    const length = Math.min(suffix, total);
    return { offset: total - length, length };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return void 0;
  if (endText === "") return { offset: start, length: total - start };
  const end = Number(endText);
  if (!Number.isSafeInteger(end) || end < start) return void 0;
  return { offset: start, length: Math.min(end, total - 1) - start + 1 };
}
__name(parseRange, "parseRange");
function etagListMatches(value, etag) {
  if (value === null) return false;
  if (value.trim() === "*") return true;
  const normalize = /* @__PURE__ */ __name((tag) => tag.trim().replace(/^W\//, ""), "normalize");
  return value.split(",").some((candidate) => normalize(candidate) === etag);
}
__name(etagListMatches, "etagListMatches");

// src/routes/media.ts
async function readMedia(request, env, store, songId, asset) {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  const key = mediaKey(songId, asset);
  if (key === void 0) return errorResponse("INVALID_OBJECT_PATH");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let head;
    try {
      head = await store.head(key);
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
    if (head === null) return errorResponse("NOT_FOUND");
    const planned = plan(request, head);
    if (planned instanceof Response) return planned;
    if (request.method === "HEAD") return new Response(null, { status: planned.status, headers: planned.headers });
    try {
      const object = await store.get(key, { range: planned.range, onlyIf: { etagMatches: head.etag } });
      if (object === null || isPreconditionFailure(object)) continue;
      return new Response(object.body, { status: planned.status, headers: planned.headers });
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
  }
  return errorResponse("STORAGE_UNAVAILABLE");
}
__name(readMedia, "readMedia");
function plan(request, object) {
  const base = new Headers({
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "bytes",
    ETag: object.httpEtag,
    "Cache-Control": "private, max-age=0, must-revalidate"
  });
  if (etagListMatches(request.headers.get("If-None-Match"), object.httpEtag)) return new Response(null, { status: 304, headers: base });
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader !== null) {
    const ifRange = request.headers.get("If-Range");
    const useRange = ifRange === null || ifRange === object.httpEtag;
    if (useRange) {
      const range = parseRange(rangeHeader, object.size);
      if (range === void 0) {
        base.set("Content-Range", `bytes */${object.size}`);
        return errorResponse("RANGE_NOT_SATISFIABLE", { headers: base });
      }
      const end = range.offset + range.length - 1;
      base.set("Content-Range", `bytes ${range.offset}-${end}/${object.size}`);
      base.set("Content-Length", String(range.length));
      return { status: 206, headers: base, range };
    }
  }
  base.set("Content-Length", String(object.size));
  return { status: 200, headers: base };
}
__name(plan, "plan");

// src/routes/security.ts
var SessionVerificationError = class extends Error {
  static {
    __name(this, "SessionVerificationError");
  }
};
async function logoutAllSessions(request, env, store) {
  const clearCookieHeaders = { "Set-Cookie": clearSessionCookie(), "Cache-Control": "no-store" };
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  let observedValidSession = false;
  try {
    await updateAuthConfig(store, async (auth) => {
      let valid;
      try {
        valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY);
      } catch {
        throw new AuthConfigError("AUTH_UNAVAILABLE");
      }
      if (!valid) {
        if (observedValidSession) return { action: "done", value: void 0 };
        throw new SessionVerificationError();
      }
      observedValidSession = true;
      return {
        action: "put",
        auth: { ...auth, session_generation: nextSessionGeneration(auth) },
        value: void 0
      };
    });
    return new Response(null, { status: 204, headers: clearCookieHeaders });
  } catch (error) {
    if (error instanceof SessionVerificationError) return errorResponse("UNAUTHENTICATED", { headers: clearCookieHeaders });
    return authFailure(error);
  }
}
__name(logoutAllSessions, "logoutAllSessions");
async function rotateUploadToken(request, env, store) {
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  const authenticated = await requireSession(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  const proof = await verifyPasswordProof(request, env, store, authenticated, REAUTH_LANE);
  if (proof instanceof Response) return proof;
  const currentMac = proof.mac;
  let token;
  let outcome;
  try {
    token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    let digest;
    try {
      digest = encodeBase64Url(await sha256Utf8(token));
    } catch {
      return errorResponse("AUTH_UNAVAILABLE");
    }
    outcome = await updateAuthConfig(store, async (auth) => {
      let valid;
      try {
        valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY);
      } catch {
        throw new AuthConfigError("AUTH_UNAVAILABLE");
      }
      if (!valid) return { action: "done", value: "UNAUTHENTICATED" };
      if (!constantTimeEqual(currentMac, decodeBase64Url(auth.password_mac.digest, 32))) {
        return { action: "done", value: "INVALID_CREDENTIALS" };
      }
      const updated = {
        ...auth,
        upload_token_hash: { algorithm: "SHA-256", digest }
      };
      return { action: "put", auth: updated, value: "ROTATED" };
    });
  } catch (error) {
    return authFailure(error);
  } finally {
    currentMac.fill(0);
  }
  if (outcome === "UNAUTHENTICATED") return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
  if (outcome === "INVALID_CREDENTIALS") return errorResponse("INVALID_CREDENTIALS");
  return new Response(JSON.stringify({ schema_version: 1, upload_token: token }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
__name(rotateUploadToken, "rotateUploadToken");
function authFailure(error, headers) {
  return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE", { headers });
}
__name(authFailure, "authFailure");

// src/routes/track-deletion.ts
var LIBRARY_UPDATE_ATTEMPTS = 8;
var DELETE_BATCH_LIMIT = 1e3;
var CLEANUP_ITERATION_LIMIT = 1e3;
var LibraryUpdateError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
  code;
  static {
    __name(this, "LibraryUpdateError");
  }
};
async function deleteTrack(request, env, store, songId) {
  const authenticated = await requireUpload(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  if (!isSongId(songId)) return errorResponse("INVALID_OBJECT_PATH");
  try {
    await removeFromLibrary(store, songId);
    await removeTrackObjects(store, songId);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error instanceof LibraryUpdateError ? error.code : "STORAGE_UNAVAILABLE");
  }
}
__name(deleteTrack, "deleteTrack");
async function removeFromLibrary(store, songId) {
  for (let attempt = 0; attempt < LIBRARY_UPDATE_ATTEMPTS; attempt += 1) {
    let snapshot;
    try {
      snapshot = await store.get(LIBRARY_KEY);
    } catch {
      throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    if (snapshot === null) return;
    if (isPreconditionFailure(snapshot)) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    let text;
    try {
      text = await new Response(snapshot.body).text();
    } catch {
      throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LibraryUpdateError("INVALID_DOCUMENT");
    }
    const validation = validateLibrary(parsed);
    if (!validation.ok) {
      throw new LibraryUpdateError(validation.code === "UNSUPPORTED_SCHEMA_MAJOR" ? "UNSUPPORTED_SCHEMA_MAJOR" : "INVALID_DOCUMENT");
    }
    const library = validation.value;
    if (!library.songs.some((song) => song.song_id === songId)) return;
    const updated = {
      ...library,
      updated_at: (/* @__PURE__ */ new Date()).toISOString(),
      songs: library.songs.filter((song) => song.song_id !== songId)
    };
    let result;
    try {
      result = await store.put(LIBRARY_KEY, stableJson(updated), {
        contentType: "application/json; charset=utf-8",
        onlyIf: { etagMatches: snapshot.etag }
      });
    } catch {
      throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    if (!isPreconditionFailure(result)) return;
  }
  throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
}
__name(removeFromLibrary, "removeFromLibrary");
async function removeTrackObjects(store, songId) {
  const prefix = trackPrefix(songId);
  const manifest = manifestKey(songId);
  if (prefix === void 0 || manifest === void 0) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
  for (let iteration = 0; iteration < CLEANUP_ITERATION_LIMIT; iteration += 1) {
    const firstPage = await store.list(prefix);
    let nonManifest = firstPage.keys.filter((key) => key !== manifest);
    if (nonManifest.length === 0 && firstPage.cursor !== void 0) {
      const nextPage = await store.list(prefix, firstPage.cursor);
      nonManifest = nextPage.keys.filter((key) => key !== manifest);
      if (nonManifest.length === 0) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    if (nonManifest.length > 0) {
      for (let offset = 0; offset < nonManifest.length; offset += DELETE_BATCH_LIMIT) {
        await store.delete(nonManifest.slice(offset, offset + DELETE_BATCH_LIMIT));
      }
      continue;
    }
    if (firstPage.keys.includes(manifest)) {
      await store.delete([manifest]);
      const remaining = await store.list(prefix);
      if (remaining.keys.length !== 0 || remaining.cursor !== void 0) throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
    }
    return;
  }
  throw new LibraryUpdateError("STORAGE_UNAVAILABLE");
}
__name(removeTrackObjects, "removeTrackObjects");

// src/auth/password-mac.ts
async function passwordMacDigest(derivedKey, pepperText) {
  const pepper = decodeBase64Url(pepperText, 32);
  return encodeBase64Url(await hmacSha256(pepper, derivedKey));
}
__name(passwordMacDigest, "passwordMacDigest");

// src/auth/setup.ts
var encoder3 = new TextEncoder();
var SETUP_TOKEN_DOMAIN = encoder3.encode("bunri-pocket/setup-token/v1\0");
var SETUP_COOKIE = "bp_setup";
var SETUP_SECONDS = 600;
var SETUP_KDF = {
  name: "PBKDF2-HMAC-SHA256",
  iterations: 6e5,
  dk_len: 32
};
async function setupTokenDigest(token) {
  let tokenBytes;
  try {
    if (token.length !== 43) return void 0;
    tokenBytes = decodeBase64Url(token, 32);
  } catch {
    return void 0;
  }
  const input = new Uint8Array(SETUP_TOKEN_DOMAIN.length + tokenBytes.length);
  input.set(SETUP_TOKEN_DOMAIN);
  input.set(tokenBytes, SETUP_TOKEN_DOMAIN.length);
  return sha256Bytes(input);
}
__name(setupTokenDigest, "setupTokenDigest");
async function verifySetupToken(token, verifierText) {
  const actual = await setupTokenDigest(token);
  if (actual === void 0) return false;
  let expected;
  try {
    expected = decodeBase64Url(verifierText ?? "", 32);
  } catch {
    throw new Error("Invalid setup verifier");
  }
  return constantTimeEqual(actual, expected);
}
__name(verifySetupToken, "verifySetupToken");
async function createSetupAuthorization(keyText, now = Math.floor(Date.now() / 1e3)) {
  const salt = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = { purpose: "setup", issued_at: now, expires_at: now + SETUP_SECONDS, salt };
  const encoded = encodeBase64Url(encoder3.encode(JSON.stringify(payload)));
  const input = `v1.${encoded}`;
  const signature = encodeBase64Url(await hmacSha256(decodeBase64Url(keyText, 32), input));
  return {
    cookie: `${input}.${signature}`,
    kdf: { ...SETUP_KDF, salt }
  };
}
__name(createSetupAuthorization, "createSetupAuthorization");
async function verifySetupAuthorization(cookieHeader, keyText, now = Math.floor(Date.now() / 1e3)) {
  const value = cookieHeader?.split(/;\s*/).find((part) => part.startsWith(`${SETUP_COOKIE}=`))?.slice(SETUP_COOKIE.length + 1);
  if (value === void 0) return void 0;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return void 0;
  try {
    const signature = decodeBase64Url(parts[2], 32);
    const expected = await hmacSha256(decodeBase64Url(keyText, 32), `${parts[0]}.${parts[1]}`);
    if (!constantTimeEqual(signature, expected)) return void 0;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
    if (!record3(payload) || Object.keys(payload).length !== 4 || payload.purpose !== "setup") return void 0;
    if (!Number.isInteger(payload.issued_at) || !Number.isInteger(payload.expires_at)) return void 0;
    if (payload.issued_at > now || payload.expires_at <= now) return void 0;
    if (payload.expires_at - payload.issued_at !== SETUP_SECONDS) return void 0;
    if (typeof payload.salt !== "string" || decodeBase64Url(payload.salt, 16).length !== 16) return void 0;
    return { ...SETUP_KDF, salt: payload.salt };
  } catch {
    return void 0;
  }
}
__name(verifySetupAuthorization, "verifySetupAuthorization");
function setupCookie(value) {
  return `${SETUP_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=${SETUP_SECONDS}`;
}
__name(setupCookie, "setupCookie");
function clearSetupCookie() {
  return `${SETUP_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=0`;
}
__name(clearSetupCookie, "clearSetupCookie");
async function buildAuthConfig(derivedKey, kdf, pepperText, uploadToken) {
  return {
    schema_version: 1,
    kdf,
    password_mac: { algorithm: "HMAC-SHA256", digest: await passwordMacDigest(derivedKey, pepperText) },
    upload_token_hash: { algorithm: "SHA-256", digest: encodeBase64Url(await sha256Utf8(uploadToken)) },
    session_generation: initialSessionGeneration(),
    setup_complete: true
  };
}
__name(buildAuthConfig, "buildAuthConfig");
function initialSessionGeneration() {
  let random = 0;
  for (const byte of crypto.getRandomValues(new Uint8Array(6))) random = random * 256 + byte;
  return 2 ** 32 + random;
}
__name(initialSessionGeneration, "initialSessionGeneration");
function record3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(record3, "record");

// src/http/bounded-json.ts
function validateJsonRequest(request) {
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("Content-Length");
  if (declared === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(declared) || Number(declared) <= 0 || !Number.isSafeInteger(Number(declared))) return errorResponse("BAD_REQUEST");
  if (Number(declared) > PASSWORD_PROOF_BODY_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  return void 0;
}
__name(validateJsonRequest, "validateJsonRequest");
async function exactJsonObject(request) {
  try {
    const bytes = await readBoundedJson(request.body, PASSWORD_PROOF_BODY_LIMIT);
    if (bytes === null) return errorResponse("PAYLOAD_TOO_LARGE");
    if (bytes.byteLength !== Number(request.headers.get("Content-Length"))) return errorResponse("BAD_REQUEST");
    const body = JSON.parse(new TextDecoder().decode(bytes));
    return record4(body) ? body : errorResponse("BAD_REQUEST");
  } catch {
    return errorResponse("BAD_REQUEST");
  }
}
__name(exactJsonObject, "exactJsonObject");
function record4(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(record4, "record");

// src/routes/setup.ts
async function setupStatus(store) {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  return json3({ schema_version: 1, state: "required" });
}
__name(setupStatus, "setupStatus");
async function authorizeSetup(request, env, store) {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH");
  try {
    const result = await env.LOGIN_RATE_LIMITER.limit({ key: PASSWORD_RATE_LIMIT_KEY });
    if (!result.success) return errorResponse("RATE_LIMITED", { headers: { "Retry-After": "10" } });
  } catch (error) {
    console.warn("setup token \u691C\u8A3C\u306E rate limiter \u3092\u5229\u7528\u3067\u304D\u306A\u3044\u305F\u3081\u3001storage throttle \u3067\u51E6\u7406\u3092\u7D9A\u884C\u3057\u307E\u3059", error instanceof Error ? error.name : "\u4E0D\u660E");
  }
  const requestError = validateJsonRequest(request);
  if (requestError !== void 0) return requestError;
  const parsed = await exactJson(request, "setup_token");
  if (parsed instanceof Response) return parsed;
  let token = parsed;
  let throttle;
  try {
    throttle = await ensureSetupThrottle(store, /* @__PURE__ */ new Date());
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  const wait = retryAfter(throttle.state, Date.now());
  if (wait !== void 0) return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
  const nowMs = Date.now();
  let reservation;
  try {
    reservation = await reserveAttempt(store, throttle, nowMs);
  } catch (error) {
    token = "";
    if (error instanceof ThrottleReservationConflict) return reservationConflictResponse2(store);
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  let valid = false;
  try {
    valid = await verifySetupToken(token, env.SETUP_TOKEN_HASH);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  } finally {
    token = "";
  }
  try {
    await commitReservedAttempt(store, valid, reservation);
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE");
  }
  if (!valid) return errorResponse("INVALID_CREDENTIALS");
  try {
    const authorization = await createSetupAuthorization(env.SESSION_HMAC_KEY);
    return json3({ schema_version: 1, kdf: authorization.kdf }, { "Set-Cookie": setupCookie(authorization.cookie) });
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  }
}
__name(authorizeSetup, "authorizeSetup");
async function reservationConflictResponse2(store) {
  let wait = 1;
  try {
    wait = retryAfter((await readThrottle(store)).state, Date.now()) ?? 1;
  } catch {
  }
  return errorResponse("LOGIN_THROTTLED", { headers: { "Retry-After": String(wait) } });
}
__name(reservationConflictResponse2, "reservationConflictResponse");
async function completeSetup(request, env, store) {
  const available = await setupAvailable(store);
  if (available instanceof Response) return available;
  if (!isSameOrigin(request, true)) return errorResponse("ORIGIN_MISMATCH", { headers: { "Set-Cookie": clearSetupCookie() } });
  const requestError = validateJsonRequest(request);
  if (requestError !== void 0) return requestError;
  let kdf;
  try {
    kdf = await verifySetupAuthorization(request.headers.get("Cookie"), env.SESSION_HMAC_KEY);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  }
  if (kdf === void 0) return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSetupCookie() } });
  const parsed = await exactJson(request, "derived_key");
  if (parsed instanceof Response) return parsed;
  let derivedKey;
  try {
    derivedKey = decodeBase64Url(parsed, 32);
    decodeBase64Url(env.PASSWORD_PEPPER, 32);
    decodeBase64Url(env.SESSION_HMAC_KEY, 32);
  } catch {
    derivedKey?.fill(0);
    return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  }
  const uploadToken = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  let auth;
  let session;
  try {
    auth = await buildAuthConfig(derivedKey, kdf, env.PASSWORD_PEPPER, uploadToken);
    session = await createSession(auth.session_generation, env.SESSION_HMAC_KEY);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  } finally {
    derivedKey.fill(0);
  }
  let result;
  try {
    result = await store.put(AUTH_KEY, stableJson(auth), {
      contentType: "application/json; charset=utf-8",
      onlyIf: { doesNotExist: true }
    });
  } catch {
    return errorResponse("STORAGE_UNAVAILABLE", { headers: { "Set-Cookie": clearSetupCookie() } });
  }
  if (isPreconditionFailure(result)) return completedResponse();
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  headers.append("Set-Cookie", sessionCookie(session));
  headers.append("Set-Cookie", clearSetupCookie());
  return new Response(JSON.stringify({ schema_version: 1, upload_token: uploadToken }), { headers });
}
__name(completeSetup, "completeSetup");
async function setupAvailable(store) {
  const auth = await readAuthState(store);
  if (auth.state === "absent") return true;
  if (auth.state === "complete") return completedResponse();
  return errorResponse(auth.state === "storage-error" ? "STORAGE_UNAVAILABLE" : "AUTH_UNAVAILABLE");
}
__name(setupAvailable, "setupAvailable");
function completedResponse() {
  return errorResponse("NOT_FOUND", { headers: { "Set-Cookie": clearSetupCookie() } });
}
__name(completedResponse, "completedResponse");
async function exactJson(request, key) {
  const body = await exactJsonObject(request);
  if (body instanceof Response) return body;
  const value = body[key];
  return Object.keys(body).length === 1 && typeof value === "string" ? value : errorResponse("BAD_REQUEST");
}
__name(exactJson, "exactJson");
function json3(value, headers) {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
  });
}
__name(json3, "json");

// src/auth/password-replacement.ts
function parsePasswordReplacement(kdf, encodedKey) {
  if (!record5(kdf) || typeof encodedKey !== "string") return errorResponse("BAD_REQUEST");
  if (Object.keys(kdf).length !== 4 || typeof kdf.name !== "string" || typeof kdf.iterations !== "number" || typeof kdf.salt !== "string" || typeof kdf.dk_len !== "number") return errorResponse("BAD_REQUEST");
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
__name(parsePasswordReplacement, "parsePasswordReplacement");
function record5(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
__name(record5, "record");

// src/routes/password-reset.ts
async function resetPassword(request, env, store) {
  const authenticated = await requireUpload(request, env, store);
  if (authenticated instanceof Response) return authenticated;
  const requestError = validateJsonRequest(request);
  if (requestError !== void 0) return requestError;
  const body = await exactJsonObject(request);
  if (body instanceof Response) return body;
  if (Object.keys(body).length !== 2) return errorResponse("BAD_REQUEST");
  const replacement = parsePasswordReplacement(body.kdf, body.derived_key);
  if (replacement instanceof Response) return replacement;
  const { salt, derivedKey } = replacement;
  let digest;
  try {
    digest = await passwordMacDigest(derivedKey, env.PASSWORD_PEPPER);
  } catch {
    return errorResponse("AUTH_UNAVAILABLE");
  } finally {
    derivedKey.fill(0);
  }
  try {
    const authorized = await updateAuthConfig(store, async (auth) => {
      if (!await uploadTokenMatches(request, auth)) return { action: "done", value: false };
      return {
        action: "put",
        auth: {
          ...auth,
          kdf: { ...auth.kdf, salt },
          password_mac: { ...auth.password_mac, digest },
          session_generation: nextSessionGeneration(auth)
        },
        value: true
      };
    });
    if (!authorized) return errorResponse("UNAUTHENTICATED");
  } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
__name(resetPassword, "resetPassword");

// src/routes/password-change.ts
async function changePassword(request, env, store) {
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
  let currentDerivedKey;
  try {
    currentDerivedKey = decodeBase64Url(encodedCurrentKey, SETUP_KDF.dk_len);
  } catch {
    derivedKey.fill(0);
    return errorResponse("BAD_REQUEST");
  }
  try {
    decodeBase64Url(env.PASSWORD_PEPPER, 32);
  } catch {
    currentDerivedKey.fill(0);
    derivedKey.fill(0);
    return errorResponse("AUTH_UNAVAILABLE");
  }
  let proof;
  try {
    proof = await concludePasswordProof(env, store, authenticated, currentDerivedKey, preconditions);
  } finally {
    currentDerivedKey.fill(0);
  }
  if (proof instanceof Response) {
    derivedKey.fill(0);
    return proof;
  }
  const currentMac = proof.mac;
  let outcome;
  try {
    let digest;
    try {
      digest = await passwordMacDigest(derivedKey, env.PASSWORD_PEPPER);
    } catch {
      return errorResponse("AUTH_UNAVAILABLE");
    } finally {
      derivedKey.fill(0);
    }
    outcome = await updateAuthConfig(store, async (auth) => {
      let valid;
      try {
        valid = await verifySession(request.headers.get("Cookie"), auth, env.SESSION_HMAC_KEY);
      } catch {
        throw new AuthConfigError("AUTH_UNAVAILABLE");
      }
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
          session_generation: generation
        },
        value: { generation }
      };
    });
  } catch (error) {
    return errorResponse(error instanceof AuthConfigError ? error.kind : "STORAGE_UNAVAILABLE");
  } finally {
    currentMac.fill(0);
  }
  if (outcome === "UNAUTHENTICATED") return errorResponse("UNAUTHENTICATED", { headers: { "Set-Cookie": clearSessionCookie() } });
  if (outcome === "INVALID_CREDENTIALS") return errorResponse("INVALID_CREDENTIALS");
  let cookie;
  try {
    cookie = sessionCookie(await createSession(outcome.generation, env.SESSION_HMAC_KEY));
  } catch {
    cookie = clearSessionCookie();
  }
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
}
__name(changePassword, "changePassword");

// src/routes/version.ts
async function appVersion(request, env, store) {
  const auth = await requireSession(request, env, store);
  if (auth instanceof Response) return auth;
  return new Response(JSON.stringify({ schema_version: 1, version: APP_VERSION }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
__name(appVersion, "appVersion");

// src/index.ts
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/favicon.ico") {
      return new Response(null, { status: 302, headers: { Location: "/favicon.svg" } });
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const store = new R2ObjectStore(env.POCKET_BUCKET);
    try {
      return await route(request, env, store, url.pathname);
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
  }
};
async function route(request, env, store, path) {
  if (path === "/api/v1/setup/status") return request.method === "GET" ? setupStatus(store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/setup/authorize") return request.method === "POST" ? authorizeSetup(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/setup/complete") return request.method === "POST" ? completeSetup(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/auth/params") return request.method === "GET" ? authParams(store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/version") return request.method === "GET" ? appVersion(request, env, store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/session") {
    if (request.method === "POST") return login(request, env, store);
    if (request.method === "DELETE") return logout(request, env, store);
    return methodNotAllowed(["POST", "DELETE"]);
  }
  if (path === "/api/v1/sessions") return request.method === "DELETE" ? logoutAllSessions(request, env, store) : methodNotAllowed(["DELETE"]);
  if (path === "/api/v1/upload-token/rotate") return request.method === "POST" ? rotateUploadToken(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/password/reset") return request.method === "POST" ? resetPassword(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/password/change") return request.method === "POST" ? changePassword(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/library") return request.method === "GET" ? readDocument(request, env, store, "library") : methodNotAllowed(["GET"]);
  if (path === "/api/v1/upload/capabilities") return request.method === "GET" ? capabilities(request, env, store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/upload/library") {
    return ["GET", "HEAD", "PUT"].includes(request.method) ? uploadJson(request, env, store, "library") : methodNotAllowed(["GET", "HEAD", "PUT"]);
  }
  const readManifest = /^\/api\/v1\/tracks\/([^/]+)\/manifest$/.exec(path);
  if (readManifest !== null) return request.method === "GET" ? readDocument(request, env, store, "manifest", readManifest[1]) : methodNotAllowed(["GET"]);
  const deleteTrackMatch = /^\/api\/v1\/tracks\/([^/]+)$/.exec(path);
  if (deleteTrackMatch !== null) return request.method === "DELETE" ? deleteTrack(request, env, store, deleteTrackMatch[1]) : methodNotAllowed(["DELETE"]);
  const uploadManifest = /^\/api\/v1\/upload\/manifest\/([^/]+)$/.exec(path);
  if (uploadManifest !== null) {
    return ["GET", "HEAD", "PUT"].includes(request.method) ? uploadJson(request, env, store, "manifest", uploadManifest[1]) : methodNotAllowed(["GET", "HEAD", "PUT"]);
  }
  const uploadMediaMatch = /^\/api\/v1\/upload\/media\/([^/]+)\/([^/]+)$/.exec(path);
  if (uploadMediaMatch !== null) {
    return ["HEAD", "PUT"].includes(request.method) ? uploadMedia(request, env, store, uploadMediaMatch[1], uploadMediaMatch[2]) : methodNotAllowed(["HEAD", "PUT"]);
  }
  const mediaMatch = /^\/api\/v1\/media\/([^/]+)\/([^/]+)$/.exec(path);
  if (mediaMatch !== null) {
    return ["GET", "HEAD"].includes(request.method) ? readMedia(request, env, store, mediaMatch[1], mediaMatch[2]) : methodNotAllowed(["GET", "HEAD"]);
  }
  return errorResponse("NOT_FOUND");
}
__name(route, "route");
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
