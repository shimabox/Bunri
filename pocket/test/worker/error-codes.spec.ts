import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { ERROR_STATUS, errorResponse, type ErrorCode } from "../../src/http/errors";
import { AUTH_KEY, LIBRARY_KEY, THROTTLE_KEY } from "../../src/protocol/keys";
import { stableJson } from "../../src/protocol/stable-json";
import manifest from "../../fixtures/protocol-v1/valid/manifest-v1.json";
import badMajor from "../../fixtures/protocol-v1/invalid/manifest-bad-major.json";
import { derivedKey, fixtureEnv, loginCookie, seedAuth, uploadToken } from "../helpers/worker-fixture";

const origin = "https://example.test";
const api = `${origin}/api/v1`;
const mediaKey = "tracks/0123456789ab/guitar.mp3";
const manifestKey = "tracks/0123456789ab/manifest.json";
const baseEnv = env as unknown as Env;
const acceptingRateLimiter: Env["LOGIN_RATE_LIMITER"] = { limit: async () => ({ success: true }) };
const testWorker = worker as unknown as { fetch(request: Request, env: Env): Promise<Response> };

describe("fixed error code responses", () => {
  it("reaches every defined code through the Worker with its complete response contract", async () => {
    const cases: Record<ErrorCode, () => Promise<Response>> = {
      BAD_REQUEST: () => fetchWorker(mediaUpload(new Uint8Array([97]), {
        "Content-Length": "invalid",
      })),
      INVALID_OBJECT_PATH: () => fetchWorker(new Request(`${api}/upload/media/not-a-song/guitar.mp3`, {
        method: "HEAD",
        headers: uploadAuthorization(),
      })),
      UNAUTHENTICATED: () => fetchWorker(new Request(`${api}/upload/capabilities`)),
      INVALID_CREDENTIALS: () => fetchWorker(loginRequest("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")),
      ORIGIN_MISMATCH: () => fetchWorker(new Request(`${api}/upload/capabilities`, {
        headers: { ...uploadAuthorization(), Origin: "https://elsewhere.example" },
      })),
      NOT_FOUND: () => fetchWorker(new Request(`${api}/unknown`)),
      METHOD_NOT_ALLOWED: () => fetchWorker(new Request(`${api}/auth/params`, { method: "POST" })),
      UNSUPPORTED_SCHEMA_MAJOR: () => fetchWorker(jsonUpload(`${api}/upload/manifest/0123456789ab`, badMajor, {
        "If-None-Match": "*",
      })),
      LENGTH_REQUIRED: () => fetchWorker(mediaUploadWithoutLength()),
      PRECONDITION_FAILED: () => fetchWorker(jsonUpload(`${api}/upload/manifest/0123456789ab`, manifest, {
        "If-Match": '"missing"',
      })),
      PAYLOAD_TOO_LARGE: () => fetchWorker(mediaUpload(new Uint8Array([97]), {
        "Content-Length": "94371841",
      })),
      UNSUPPORTED_MEDIA_TYPE: () => fetchWorker(mediaUpload(new Uint8Array([97]), {
        "Content-Type": "audio/wav",
      })),
      RANGE_NOT_SATISFIABLE: async () => {
        await fixtureEnv.POCKET_BUCKET.put(mediaKey, new Uint8Array([0, 1, 2]));
        const cookie = await loginCookie({ fetch: fetchWorker });
        return fetchWorker(new Request(`${api}/media/0123456789ab/guitar.mp3`, {
          headers: { Cookie: cookie, Range: "bytes=3-" },
        }));
      },
      INVALID_DOCUMENT: () => fetchWorker(jsonUpload(`${api}/upload/manifest/ffffffffffff`, manifest, {
        "If-None-Match": "*",
      })),
      CONTENT_MISMATCH: () => fetchWorker(mediaUpload(new Uint8Array([97]), {
        "X-Bunri-Content-SHA256": "0".repeat(64),
      })),
      UNSUPPORTED_KDF: () => fetchWorker(passwordReset({
        kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600001, salt: "EBESExQVFhcYGRobHB0eHw", dk_len: 32 },
        derived_key: derivedKey,
      })),
      PRECONDITION_REQUIRED: () => fetchWorker(jsonUpload(`${api}/upload/manifest/0123456789ab`, manifest)),
      LOGIN_THROTTLED: async () => {
        const now = Date.now();
        await fixtureEnv.POCKET_BUCKET.put(THROTTLE_KEY, stableJson({
          version: 1,
          failures: 1,
          not_before: new Date(now + 60_000).toISOString(),
          updated_at: new Date(now).toISOString(),
        }));
        return fetchWorker(loginRequest(derivedKey));
      },
      RATE_LIMITED: () => fetchWorker(loginRequest(derivedKey), {
        limit: async () => ({ success: false }),
      }),
      AUTH_UNAVAILABLE: async () => {
        await fixtureEnv.POCKET_BUCKET.delete(AUTH_KEY);
        return fetchWorker(new Request(`${api}/auth/params`));
      },
      STORAGE_UNAVAILABLE: async () => {
        await fixtureEnv.POCKET_BUCKET.put(THROTTLE_KEY, "not json");
        return fetchWorker(loginRequest(derivedKey));
      },
    };
    const reached = new Set<ErrorCode>();
    expect(Object.keys(ERROR_STATUS)).toHaveLength(21);

    for (const [code, status] of Object.entries(ERROR_STATUS) as Array<[ErrorCode, number]>) {
      await resetCaseState();
      const response = await cases[code]();
      expect(response.status, code).toBe(status);

      if (code === "RANGE_NOT_SATISFIABLE") {
        expect(await response.text(), code).toBe("");
        expect(response.headers.get("Content-Range"), code).toBe("bytes */3");
      } else {
        const body = await response.json() as { error: Record<string, unknown> };
        expect(body, code).toMatchObject({ error: { code } });
        if (code === "UNSUPPORTED_SCHEMA_MAJOR") {
          expect(body.error, code).toMatchObject({ supported_schema_major: 1 });
        }
        if (code === "UNSUPPORTED_KDF") {
          expect(status, code).toBe(422);
          expect(body, code).toEqual({ error: { code, message: "この KDF パラメータには対応していません" } });
        }
      }
      if (code === "METHOD_NOT_ALLOWED") expect(response.headers.get("Allow"), code).toBe("GET");
      if (code === "LOGIN_THROTTLED") expect(response.headers.get("Retry-After"), code).toMatch(/^\d+$/);
      if (code === "RATE_LIMITED") expect(response.headers.get("Retry-After"), code).toBe("10");
      reached.add(code);
    }

    expect(reached).toEqual(new Set(Object.keys(ERROR_STATUS)));
  });

  it("rejects codes outside the fixed table at type-check and runtime", () => {
    if (false) {
      // @ts-expect-error Error responses only accept codes from ERROR_STATUS.
      errorResponse("OUTSIDE_FIXED_TABLE");
    }
    expect(() => errorResponse("OUTSIDE_FIXED_TABLE" as ErrorCode)).toThrow(/Unknown error code/);
  });
});

async function resetCaseState(): Promise<void> {
  await seedAuth();
  for (const key of [LIBRARY_KEY, manifestKey, mediaKey]) await fixtureEnv.POCKET_BUCKET.delete(key);
}

function fetchWorker(request: Request, rateLimiter = acceptingRateLimiter): Promise<Response> {
  return testWorker.fetch(request, { ...baseEnv, LOGIN_RATE_LIMITER: rateLimiter });
}

function uploadAuthorization(): Record<string, string> {
  return { Authorization: `Bearer ${uploadToken}` };
}

function loginRequest(key: string): Request {
  const body = JSON.stringify({ derived_key: key });
  return new Request(`${api}/session`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
    },
    body,
  });
}

function passwordReset(value: unknown): Request {
  const body = JSON.stringify(value);
  return new Request(`${api}/password/reset`, {
    method: "POST",
    headers: {
      ...uploadAuthorization(),
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
    },
    body,
  });
}

function mediaUpload(body: Uint8Array, overrides: Record<string, string> = {}): Request {
  return new Request(`${api}/upload/media/0123456789ab/guitar.mp3`, {
    method: "PUT",
    headers: {
      ...uploadAuthorization(),
      "Content-Type": "audio/mpeg",
      "Content-Length": String(body.length),
      "X-Bunri-Content-SHA256": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
      ...overrides,
    },
    body: body.buffer as ArrayBuffer,
  });
}

function mediaUploadWithoutLength(): Request {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([97]));
      controller.close();
    },
  });
  return new Request(`${api}/upload/media/0123456789ab/guitar.mp3`, {
    method: "PUT",
    headers: {
      ...uploadAuthorization(),
      "Content-Type": "audio/mpeg",
      "X-Bunri-Content-SHA256": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
    },
    body,
    duplex: "half",
  } as RequestInit);
}

function jsonUpload(url: string, value: unknown, extra: Record<string, string> = {}): Request {
  const body = JSON.stringify(value);
  return new Request(url, {
    method: "PUT",
    headers: {
      ...uploadAuthorization(),
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
      ...extra,
    },
    body,
  });
}
