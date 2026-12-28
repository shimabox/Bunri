import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import panSplitManifest from "../../fixtures/protocol-v1/valid/manifest-v1-pan-split.json";
import { stableJson } from "../../src/protocol/stable-json";
import { derivedKey, fixtureEnv, loginCookie, seedAuth, uploadToken } from "../helpers/worker-fixture";

const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const origin = "https://example.test";
const library = { schema_version: "1.0", updated_at: "2026-08-29T00:00:00.000Z", songs: [{ song_id: "0123456789ab", title: "テスト曲", manifest: "tracks/0123456789ab/manifest.json", has_original: true, instruments: [{ target: "guitar", label: "ギター" }], updated_at: "2026-08-29T00:00:00.000Z" }] };
const manifest = { schema_version: "1.0", song_id: "0123456789ab", title: "テスト曲", source: { algorithm: "sha1", digest: "0123456789abcdef0123456789abcdef01234567", cache_key: "0123456789ab" }, original: { path: "original.mp3", content_type: "audio/mpeg", bytes: 24, sha256: "0".repeat(64) }, instruments: [{ target: "guitar", label: "ギター", stems: [{ role: "target", path: "guitar.mp3", content_type: "audio/mpeg", bytes: 24, sha256: "1".repeat(64) }, { role: "backing", path: "guitar.backing.mp3", content_type: "audio/mpeg", bytes: 24, sha256: "2".repeat(64) }] }], updated_at: "2026-08-29T00:00:00.000Z" };

describe("PWA Worker flow", () => {
  beforeEach(async () => {
    await seedAuth();
    await fixtureEnv.POCKET_BUCKET.put("library.json", stableJson(library));
    await fixtureEnv.POCKET_BUCKET.put("tracks/0123456789ab/manifest.json", stableJson(manifest));
  });

  it("uses auth parameters, fixture login, Cookie, library, and manifest in order", async () => {
    const params = await worker.fetch(new Request(`${origin}/api/v1/auth/params`));
    expect(await params.json()).toMatchObject({ kdf: { iterations: 600000, dk_len: 32 } });
    const body = JSON.stringify({ derived_key: "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts" });
    const login = await worker.fetch(new Request(`${origin}/api/v1/session`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length) }, body }));
    expect(login.status).toBe(204);
    const cookie = login.headers.get("Set-Cookie")!.split(";", 1)[0]!;
    const shelf = await worker.fetch(new Request(`${origin}/api/v1/library`, { headers: { Cookie: cookie } }));
    expect(await shelf.json()).toMatchObject({ songs: [{ title: "テスト曲" }] });
    const detail = await worker.fetch(new Request(`${origin}/api/v1/tracks/0123456789ab/manifest`, { headers: { Cookie: cookie } }));
    expect(await detail.json()).toMatchObject({ title: "テスト曲", instruments: [{ label: "ギター" }] });
  });

  it("logs in with the salt that auth parameters return after a password reset", async () => {
    const derivedKeyBySalt: Record<string, string> = {
      AAECAwQFBgcICQoLDA0ODw: derivedKey,
      EBESExQVFhcYGRobHB0eHw: "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI",
    };
    const loginLikePwa = async (): Promise<{ salt: string; response: Response }> => {
      const params = await worker.fetch(new Request(`${origin}/api/v1/auth/params`));
      const { kdf } = await params.json() as { kdf: { salt: string } };
      const body = JSON.stringify({ derived_key: derivedKeyBySalt[kdf.salt] });
      const response = await worker.fetch(new Request(`${origin}/api/v1/session`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length) }, body }));
      return { salt: kdf.salt, response };
    };
    const before = await loginLikePwa();
    expect(before.salt).toBe("AAECAwQFBgcICQoLDA0ODw");
    expect(before.response.status).toBe(204);

    const resetBody = JSON.stringify({
      kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "EBESExQVFhcYGRobHB0eHw", dk_len: 32 },
      derived_key: derivedKeyBySalt.EBESExQVFhcYGRobHB0eHw,
    });
    const reset = await worker.fetch(new Request(`${origin}/api/v1/password/reset`, { method: "POST", headers: { Authorization: `Bearer ${uploadToken}`, "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(resetBody).length) }, body: resetBody }));
    expect(reset.status).toBe(204);

    const after = await loginLikePwa();
    expect(after.salt).toBe("EBESExQVFhcYGRobHB0eHw");
    expect(after.response.status).toBe(204);
    const cookie = after.response.headers.get("Set-Cookie")!.split(";", 1)[0]!;
    const shelf = await worker.fetch(new Request(`${origin}/api/v1/library`, { headers: { Cookie: cookie } }));
    expect(await shelf.json()).toMatchObject({ songs: [{ title: "テスト曲" }] });
  });

  it("returns a pan split manifest with left and right stems as canonical JSON", async () => {
    const shuffled = { ...panSplitManifest, instruments: panSplitManifest.instruments.map((instrument) => ({ stems: instrument.stems, pan_split: instrument.pan_split, label: instrument.label, target: instrument.target })) };
    await fixtureEnv.POCKET_BUCKET.put("tracks/0123456789ab/manifest.json", JSON.stringify(shuffled));
    const cookie = await loginCookie(worker);
    const detail = await worker.fetch(new Request(`${origin}/api/v1/tracks/0123456789ab/manifest`, { headers: { Cookie: cookie } }));
    expect(detail.status).toBe(200);
    const text = await detail.text();
    expect(text).toBe(stableJson(panSplitManifest));
    const document = JSON.parse(text) as typeof panSplitManifest;
    expect(document.instruments[0]).toMatchObject({
      pan_split: "left_right",
      stems: [{ role: "target" }, { role: "backing" }, { role: "left", path: "guitar.left.mp3" }, { role: "right", path: "guitar.right.mp3" }],
    });
    expect(document.instruments[1]).toMatchObject({ pan_split: "single" });
  });
});
