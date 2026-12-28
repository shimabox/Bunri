import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseSmokeArgs, readToken, runSmoke, type HiddenInputTty } from "../../scripts/smoke";

const token = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8";
const read = (url: URL) => readFile(url);
type AuthVector = { salt: string; derived_key: string };
const [loginVector, resetVector] = JSON.parse(await readFile(new URL("../../fixtures/auth-v1/vectors.json", import.meta.url), "utf8")).vectors as [AuthVector, AuthVector];

describe("fixture smoke", () => {
  it("validates and normalizes target URLs", () => {
    expect(parseSmokeArgs(["--base-url", "http://127.0.0.1:8787/"])).toEqual({ baseUrl: "http://127.0.0.1:8787", uploadTokenStdin: false });
    expect(parseSmokeArgs(["--base-url", "https://pocket.example/", "--upload-token-stdin"])).toEqual({ baseUrl: "https://pocket.example", uploadTokenStdin: true });
    expect(() => parseSmokeArgs(["--base-url", "http://pocket.example"])).toThrow();
    expect(() => parseSmokeArgs(["--base-url", "https://user:p@example.test"])).toThrow();
    expect(() => parseSmokeArgs(["--base-url", "https://example.test/?x=1"])).toThrow();
  });

  it("uploads, deletes to an empty shelf, repeats deletion, restores the fixture, and logs out", async () => {
    const server = fixtureServer();
    const output: string[] = [];
    await runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async (stdin) => { expect(stdin).toBe(true); return token; },
      output: (message) => output.push(message),
      fetch: server.fetch,
    });
    const mediaPut = server.calls.indexOf("PUT /api/v1/upload/media/0123456789ab/guitar.mp3");
    const manifestPut = server.calls.indexOf("PUT /api/v1/upload/manifest/0123456789ab");
    const libraryPut = server.calls.indexOf("PUT /api/v1/upload/library");
    expect(mediaPut).toBeGreaterThan(-1);
    expect(manifestPut).toBeGreaterThan(mediaPut);
    expect(libraryPut).toBeGreaterThan(manifestPut);
    expect(server.calls.filter((call) => call.startsWith("PUT "))).toEqual([
      "PUT /api/v1/upload/media/0123456789ab/guitar.mp3",
      "PUT /api/v1/upload/manifest/0123456789ab",
      "PUT /api/v1/upload/library",
      "PUT /api/v1/upload/media/0123456789ab/guitar.mp3",
      "PUT /api/v1/upload/manifest/0123456789ab",
      "PUT /api/v1/upload/library",
    ]);
    expect(server.calls.filter((call) => call === "DELETE /api/v1/tracks/0123456789ab")).toHaveLength(2);
    expect(server.calls.slice(-7)).toEqual([
      "DELETE /api/v1/session",
      "GET /api/v1/library",
      "POST /api/v1/password/reset",
      "POST /api/v1/session",
      "POST /api/v1/session",
      "POST /api/v1/password/reset",
      "POST /api/v1/session",
    ]);
    expect(output.at(-1)).toBe("fixture スモークテストが正常に完了しました。");
    expect(output.join("\n")).not.toContain("seed:fixture");
  });

  it("resets the password with the second vector and restores the first one", async () => {
    const server = fixtureServer();
    await runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: () => undefined,
      fetch: server.fetch,
      sleep: async () => { throw new Error("unexpected wait"); },
    });
    expect(server.resets).toEqual([
      { kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: resetVector.salt, dk_len: 32 }, derived_key: resetVector.derived_key },
      { kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: loginVector.salt, dk_len: 32 }, derived_key: loginVector.derived_key },
    ]);
    expect(server.logins.slice(-3)).toEqual([
      { derivedKey: resetVector.derived_key, status: 204 },
      { derivedKey: loginVector.derived_key, status: 401 },
      { derivedKey: loginVector.derived_key, status: 204 },
    ]);
    expect(server.password()).toEqual({ salt: loginVector.salt, derivedKey: loginVector.derived_key });
  });

  it.each([
    ["the advertised seconds", "7", 7000],
    ["at most sixty seconds", "600", 60_000],
    ["at least one second", "0", 1000],
    ["sixty seconds without a usable header", null, 60_000],
  ] as const)("waits %s before retrying a throttled login", async (_label, retryAfter, expected) => {
    const server = fixtureServer(undefined, validCapabilities, { throttled: 2, retryAfter });
    const waits: number[] = [];
    const output: string[] = [];
    await runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: (message) => output.push(message),
      fetch: server.fetch,
      sleep: async (milliseconds) => { waits.push(milliseconds); },
    });
    expect(waits).toEqual([expected, expected]);
    expect(server.logins.slice(-3).map((login) => login.status)).toEqual([429, 429, 204]);
    expect(server.password()).toEqual({ salt: loginVector.salt, derivedKey: loginVector.derived_key });
    expect(output.at(-1)).toBe("fixture スモークテストが正常に完了しました。");
  });

  it("fails when a login is still throttled after three retries", async () => {
    const server = fixtureServer(undefined, validCapabilities, { throttled: 4, retryAfter: "1" });
    const waits: number[] = [];
    const output: string[] = [];
    await expect(runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: (message) => output.push(message),
      fetch: server.fetch,
      sleep: async (milliseconds) => { waits.push(milliseconds); },
    })).rejects.toThrow(/スモークテストの検証に失敗しました: .*status 429/);
    expect(waits).toEqual([1000, 1000, 1000]);
    expect(server.logins.slice(-4).map((login) => login.status)).toEqual([429, 429, 429, 429]);
    expect(output.at(-1)).toContain("npm run seed:fixture");
  });

  it.each([
    ["the reset is rejected", "reset-rejected"],
    ["the new derived key is rejected", "new-key-rejected"],
    ["the previous derived key is still accepted", "old-key-accepted"],
    ["the previous derived key is rejected with another code", "old-key-code"],
    ["the fixture password is not restored", "restore-rejected"],
  ] as const)("fails and points to the fixture seed when %s", async (_label, fault) => {
    const server = fixtureServer(fault);
    const output: string[] = [];
    await expect(runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: (message) => output.push(message),
      fetch: server.fetch,
      sleep: async () => undefined,
    })).rejects.toThrow(/スモークテストの検証に失敗しました/);
    expect(output.at(-1)).toContain("npm run seed:fixture");
    expect(output.join("\n")).not.toContain("正常に完了しました");
  });

  it.each([
    ["full media byte comparison", "full-media"],
    ["range byte comparison", "range-media"],
    ["HEAD empty body", "head-body"],
    ["manifest fixture comparison", "manifest"],
    ["library fixture song", "library"],
    ["post-logout authentication", "logout-read"],
    ["second-pass media skip", "media-resend"],
    ["unchanged JSON ETag", "json-etag"],
  ] as const)("fails when the %s assertion is violated", async (_label, fault) => {
    const server = fixtureServer(fault);
    await expect(runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: () => undefined,
      fetch: server.fetch,
    })).rejects.toThrow(/スモークテストの検証に失敗しました/);
  });

  it.each(capabilityAssertions.flatMap(({ path, different }) => [
    [`${path} is missing`, capabilityResponse(path, undefined, true)],
    [`${path} differs`, capabilityResponse(path, different, false)],
  ] as const))("fails when capability %s", async (_label, capabilities) => {
    await expect(runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: () => undefined,
      fetch: fixtureServer(undefined, capabilities).fetch,
    })).rejects.toThrow(/capabilities が一致しません/);
  });

  it.each([
    ["is missing", undefined, true],
    ["contains an extra value", ["audio/mpeg", "audio/wav"], false],
    ["is empty", [], false],
    ["contains a replacement value", ["audio/ogg"], false],
    ["is not an array", "audio/mpeg", false],
  ] as const)("fails when capability media.content_types %s", async (_label, contentTypes, remove) => {
    const capabilities = capabilityResponse("media.content_types", contentTypes, remove);
    await expect(runSmoke(["--base-url", "http://127.0.0.1:8787", "--upload-token-stdin"], {
      read,
      token: async () => token,
      output: () => undefined,
      fetch: fixtureServer(undefined, capabilities).fetch,
    })).rejects.toThrow(/capabilities が一致しません/);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("restores hidden-input TTY state before %s termination", async (signal) => {
    const handlers = new Map<string, () => void>();
    const rawModes: boolean[] = [];
    const removedSignals: string[] = [];
    const terminations: string[] = [];
    const tty: HiddenInputTty = {
      input: {
        isTTY: true,
        setRawMode: (enabled) => { rawModes.push(enabled); },
        resume: () => undefined,
        pause: () => undefined,
        on: () => undefined,
        off: () => undefined,
      },
      output: { isTTY: true, write: () => undefined },
      signals: {
        on: (name, handler) => { handlers.set(name, handler); },
        off: (name) => { removedSignals.push(name); handlers.delete(name); },
        terminate: (name) => { terminations.push(name); },
      },
    };
    const pending = readToken(false, tty);
    handlers.get(signal)!();
    await expect(pending).rejects.toThrow(`${signal} によりスモークテストを終了しました`);
    expect(rawModes).toEqual([true, false]);
    expect(removedSignals).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    expect(terminations).toEqual([signal]);
  });

  it("reports failed assertions without exposing credentials", async () => {
    await expect(runSmoke(["--base-url", "https://example.test"], {
      read,
      token: async () => token,
      output: () => undefined,
      fetch: async () => new Response(null, { status: 500 }),
    })).rejects.not.toThrow(token);
  });
});

type Fault = "full-media" | "range-media" | "head-body" | "manifest" | "library" | "logout-read" | "media-resend" | "json-etag"
  | "reset-rejected" | "new-key-rejected" | "old-key-accepted" | "old-key-code" | "restore-rejected";

interface ResetBody { kdf: { name: string; iterations: number; salt: string; dk_len: number }; derived_key: string }
interface FixtureServer {
  calls: string[];
  resets: ResetBody[];
  logins: Array<{ derivedKey: string; status: number }>;
  password(): { salt: string; derivedKey: string };
  fetch(request: Request): Promise<Response>;
}

const validCapabilities = {
  api: { major: 1 },
  schemas: { manifest: { major: 1 }, library: { major: 1 } },
  limits: { media_bytes: 94_371_840, json_bytes: 1_048_576 },
  media: { content_types: ["audio/mpeg"], hash: "SHA-256", conditional_json_put: true },
};

const capabilityAssertions: ReadonlyArray<{ path: string; different: unknown }> = [
  { path: "api.major", different: 2 },
  { path: "schemas.manifest.major", different: 2 },
  { path: "schemas.library.major", different: 2 },
  { path: "limits.media_bytes", different: 94_371_839 },
  { path: "limits.json_bytes", different: 1_048_575 },
  { path: "media.hash", different: "MD5" },
  { path: "media.conditional_json_put", different: false },
];

function capabilityResponse(path: string, value: unknown, remove: boolean): unknown {
  const result = structuredClone(validCapabilities) as Record<string, unknown>;
  const parts = path.split(".");
  let target = result;
  for (const part of parts.slice(0, -1)) target = target[part] as Record<string, unknown>;
  if (remove) delete target[parts.at(-1)!];
  else target[parts.at(-1)!] = value;
  return result;
}

// `throttled` is the number of logins answered with 429 once the fixture password has been restored.
function fixtureServer(fault?: Fault, capabilitiesBody: unknown = validCapabilities, throttle: { throttled: number; retryAfter: string | null } = { throttled: 0, retryAfter: null }): FixtureServer {
  const calls: string[] = [];
  const resets: ResetBody[] = [];
  const logins: Array<{ derivedKey: string; status: number }> = [];
  let salt: string = loginVector.salt;
  let derivedKey: string = loginVector.derived_key;
  let throttled = throttle.throttled;
  let media: Uint8Array | undefined;
  let manifest: Uint8Array | undefined;
  let library: Uint8Array | undefined;
  let loggedOut = false;
  let uploadMediaHeadCount = 0;
  let jsonHeadCount = 0;
  const mediaDigest = "01316c8ec960ebe91747508e865d42eef794073d8d6c17eeb87d6f495bcb760b";
  return {
    calls,
    resets,
    logins,
    password: () => ({ salt, derivedKey }),
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (path.endsWith("/auth/params")) return json({ schema_version: 1, kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt, dk_len: 32 } });
      if (path === "/api/v1/password/reset" && request.method === "POST") {
        expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
        expect(request.headers.get("Content-Type")).toBe("application/json");
        expect(request.headers.has("Origin")).toBe(false);
        expect(request.headers.has("Cookie")).toBe(false);
        const text = await request.text();
        expect(request.headers.get("Content-Length")).toBe(String(Buffer.byteLength(text)));
        const body = JSON.parse(text) as ResetBody;
        resets.push(body);
        if (fault === "reset-rejected" || (fault === "restore-rejected" && resets.length === 2)) return errorJson(404, "NOT_FOUND");
        salt = body.kdf.salt;
        derivedKey = body.derived_key;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/session") && request.method === "POST") {
        expect(request.headers.get("Content-Length")).not.toBeNull();
        expect(request.headers.get("Origin")).toBe(new URL(request.url).origin);
        const submitted = (JSON.parse(await request.text()) as { derived_key: string }).derived_key;
        const response = loginResponse(submitted);
        logins.push({ derivedKey: submitted, status: response.status });
        return response;
      }
      if (path.endsWith("/session") && request.method === "DELETE") { loggedOut = true; return new Response(null, { status: 204 }); }
      if (path.endsWith("/capabilities")) return json(capabilitiesBody);
      if (path === "/api/v1/tracks/0123456789ab" && request.method === "DELETE") {
        expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
        expect(request.body).toBeNull();
        media = undefined;
        manifest = undefined;
        if (library !== undefined) {
          const document = JSON.parse(new TextDecoder().decode(library)) as { songs?: Array<{ song_id?: string }> };
          document.songs = document.songs?.filter((song) => song.song_id !== "0123456789ab") ?? [];
          library = new TextEncoder().encode(JSON.stringify(document));
        }
        return new Response(null, { status: 204 });
      }
      if (path.includes("/upload/media/")) {
        if (request.method === "PUT") { media = new Uint8Array(await request.arrayBuffer()); return new Response(null, { status: 201 }); }
        uploadMediaHeadCount += 1;
        if (media === undefined) return new Response(null, { status: 404 });
        const digest = fault === "media-resend" && uploadMediaHeadCount >= 3 ? "0".repeat(64) : mediaDigest;
        return new Response(null, { status: 200, headers: { "Content-Length": String(media.length), "X-Bunri-Content-SHA256": digest, ETag: '"media-1"' } });
      }
      if (path.includes("/upload/manifest/") || path.endsWith("/upload/library")) {
        const isManifest = path.includes("/upload/manifest/");
        const current = isManifest ? manifest : library;
        if (request.method === "PUT") {
          const value = new Uint8Array(await request.arrayBuffer());
          if (isManifest) manifest = value; else library = value;
          return new Response(null, { status: 201 });
        }
        if (request.method === "HEAD") {
          if (current === undefined) return new Response(null, { status: 404 });
          jsonHeadCount += 1;
          const suffix = fault === "json-etag" ? jsonHeadCount : 1;
          return new Response(null, { status: 200, headers: { ETag: isManifest ? `"manifest-${suffix}"` : `"library-${suffix}"` } });
        }
        return current === undefined ? new Response(null, { status: 404 }) : new Response(current.slice());
      }
      if (path.endsWith("/manifest")) {
        if (manifest === undefined) return new Response(null, { status: 404 });
        return new Response(fault === "manifest" ? new TextEncoder().encode("{}") : manifest.slice());
      }
      if (path.endsWith("/library")) {
        if (loggedOut) expect(request.headers.get("Cookie")).toBeNull();
        if (loggedOut && fault !== "logout-read") return new Response(null, { status: 401 });
        if (fault === "library") return json({ schema_version: "1.0", songs: [] });
        return library === undefined ? new Response(null, { status: 404 }) : new Response(library.slice());
      }
      if (path.includes("/media/")) {
        if (request.method === "HEAD") return new Response(fault === "head-body" ? new Uint8Array([1]) : null, { status: 200 });
        if (media === undefined) return new Response(null, { status: 404 });
        if (request.headers.has("Range")) {
          const bytes = fault === "range-media" ? new Uint8Array([9, 9, 9]) : media.slice(1, 4);
          return new Response(bytes, { status: 206, headers: { "Content-Range": `bytes 1-3/${media.length}` } });
        }
        return new Response(fault === "full-media" ? new Uint8Array([9]) : media.slice(), { status: 200 });
      }
      return new Response(null, { status: 500 });
    },
  };

  function loginResponse(submitted: string): Response {
    if (resets.length === 2 && throttled > 0) {
      throttled -= 1;
      const headers = new Headers({ "Content-Type": "application/json" });
      if (throttle.retryAfter !== null) headers.set("Retry-After", throttle.retryAfter);
      return new Response(JSON.stringify({ error: { code: "LOGIN_THROTTLED" } }), { status: 429, headers });
    }
    const accepted = new Response(null, { status: 204, headers: { "Set-Cookie": "bp_session=v1.fixture.signature; HttpOnly" } });
    if (submitted === derivedKey) return fault === "new-key-rejected" && resets.length === 1 ? errorJson(401, "INVALID_CREDENTIALS") : accepted;
    if (fault === "old-key-accepted") return accepted;
    return errorJson(401, fault === "old-key-code" ? "UNAUTHENTICATED" : "INVALID_CREDENTIALS");
  }
}

function errorJson(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code, message: code } }), { status, headers: { "Content-Type": "application/json" } });
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}
