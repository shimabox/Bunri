import { exports as workerExports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixtureEnv, loginCookie, seedAuth } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const mediaUrl = (asset: string) => `https://example.test/api/v1/media/0123456789ab/${asset}`;
const mediaObjectKey = (asset: string) => `tracks/0123456789ab/${asset}`;

// One login per file keeps the suite below the login rate limit.
let cookie: string;
beforeAll(async () => {
  await seedAuth();
  cookie = await loginCookie(worker);
});

describe.each(["guitar.mp3", "guitar.left.mp3", "guitar.right.mp3"])("private media byte ranges for %s", (asset) => {
  const url = mediaUrl(asset);
  beforeEach(async () => {
    await seedAuth();
    await fixtureEnv.POCKET_BUCKET.put(mediaObjectKey(asset), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), { httpMetadata: { contentType: "audio/mpeg" } });
  });

  it("serves full GET and rejects unauthenticated access", async () => {
    expect((await worker.fetch(new Request(url))).status).toBe(401);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it.each([
    ["bytes=1-3", "bytes 1-3/10", [1, 2, 3]],
    ["bytes=8-", "bytes 8-9/10", [8, 9]],
    ["bytes=-3", "bytes 7-9/10", [7, 8, 9]],
    ["bytes=-20", "bytes 0-9/10", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ["bytes=8-99", "bytes 8-9/10", [8, 9]],
  ])("normalizes %s", async (range, contentRange, expected) => {
    const response = await get({ Range: range as string });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe(contentRange);
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(expected);
  });

  it.each(["bytes=10-", "bytes=-0", "items=0-1", "bytes=4-2", "bytes=0-1,3-4", "bytes= 1-2"])("returns empty 416 for %s", async (range) => {
    const response = await get({ Range: range });
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */10");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it("evaluates validators and HEAD without returning bodies", async () => {
    const first = await get();
    const etag = first.headers.get("ETag")!;
    const notModified = await get({ "If-None-Match": `W/${etag}, "other"`, Range: "bytes=0-1" });
    expect(notModified.status).toBe(304);
    const ifRangeMatch = await get({ Range: "bytes=0-1", "If-Range": etag });
    expect(ifRangeMatch.status).toBe(206);
    const ifRangeMismatch = await get({ Range: "bytes=0-1", "If-Range": '"other"' });
    expect(ifRangeMismatch.status).toBe(200);
    const head = await get({ Range: "bytes=0-1" }, "HEAD");
    expect(head.status).toBe(206);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  function get(headers: Record<string, string> = {}, method = "GET") {
    return worker.fetch(new Request(url, { method, headers: { Cookie: cookie, ...headers } }));
  }
});

describe("pan split media header parity", () => {
  beforeEach(async () => {
    await seedAuth();
    for (const asset of ["guitar.mp3", "guitar.left.mp3", "guitar.right.mp3"]) {
      await fixtureEnv.POCKET_BUCKET.put(mediaObjectKey(asset), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), { httpMetadata: { contentType: "audio/mpeg" } });
    }
  });

  it.each([
    ["full GET", "GET", {}],
    ["range GET", "GET", { Range: "bytes=2-5" }],
    ["unsatisfiable range", "GET", { Range: "bytes=10-" }],
    ["full HEAD", "HEAD", {}],
    ["range HEAD", "HEAD", { Range: "bytes=2-5" }],
  ] as const)("returns the same status and headers for L/R as the target stem on %s", async (_name, method, headers) => {
    const expected = await describeResponse("guitar.mp3", method, headers);
    expect(await describeResponse("guitar.left.mp3", method, headers)).toEqual(expected);
    expect(await describeResponse("guitar.right.mp3", method, headers)).toEqual(expected);
  });

  it("returns the same 304 headers for L/R as the target stem", async () => {
    const expected = await conditional("guitar.mp3");
    expect(await conditional("guitar.left.mp3")).toEqual(expected);
    expect(await conditional("guitar.right.mp3")).toEqual(expected);
  });

  async function conditional(asset: string) {
    const first = await fetchMedia(asset, "GET", {});
    await first.arrayBuffer();
    return describeResponse(asset, "GET", { "If-None-Match": first.headers.get("ETag")! });
  }

  async function describeResponse(asset: string, method: string, headers: Readonly<Record<string, string>>) {
    const response = await fetchMedia(asset, method, headers);
    const body = new Uint8Array(await response.arrayBuffer());
    const names = [...response.headers.keys()].filter((name) => name !== "etag").sort();
    return {
      status: response.status,
      hasEtag: response.headers.has("ETag"),
      headers: Object.fromEntries(names.map((name) => [name, response.headers.get(name)])),
      body: Array.from(body),
    };
  }

  function fetchMedia(asset: string, method: string, headers: Readonly<Record<string, string>>) {
    return worker.fetch(new Request(mediaUrl(asset), { method, headers: { Cookie: cookie, ...headers } }));
  }
});
