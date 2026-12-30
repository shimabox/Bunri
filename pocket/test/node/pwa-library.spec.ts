import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../public/api.js";
import { buildTrackOptions, isLibrary, isManifest, panSplitStatus } from "../../public/library.js";
import type { ManifestDocument, ManifestInstrument, PanSplitStatus } from "../../public/library.js";

describe("PWA library mapping", () => {
  it("creates Japanese names and media URLs for original and multiple instruments", () => {
    const tracks = buildTrackOptions({
      schema_version: "1.0", song_id: "0123456789ab", title: "曲", original: { path: "original.mp3" },
      instruments: [
        { target: "guitar", label: "ギター", stems: [{ role: "target", path: "guitar.mp3" }, { role: "backing", path: "guitar.backing.mp3" }] },
        { target: "bass", label: "ベース", stems: [{ role: "target", path: "bass.mp3" }, { role: "backing", path: "bass.backing.mp3" }] },
      ],
    });
    expect(tracks.map(({ label, url, kind, instrumentTarget }) => [label, url, kind, instrumentTarget])).toEqual([
      ["原曲", "/api/v1/media/0123456789ab/original.mp3", "original", null],
      ["ギターのみ", "/api/v1/media/0123456789ab/guitar.mp3", "target", "guitar"],
      ["ギターなし", "/api/v1/media/0123456789ab/guitar.backing.mp3", "backing", "guitar"],
      ["ベースのみ", "/api/v1/media/0123456789ab/bass.mp3", "target", "bass"],
      ["ベースなし", "/api/v1/media/0123456789ab/bass.backing.mp3", "backing", "bass"],
    ]);
  });

  it("omits original when absent without leaving a placeholder", () => {
    const tracks = buildTrackOptions({
      schema_version: "1.0", song_id: "0123456789ab", title: "曲", original: null,
      instruments: [
        { target: "guitar", label: "ギター", stems: [{ role: "target", path: "guitar.mp3" }, { role: "backing", path: "guitar.backing.mp3" }] },
      ],
    });
    expect(tracks.map(({ id, kind, instrumentTarget }) => [id, kind, instrumentTarget])).toEqual([
      ["guitar:target", "target", "guitar"],
      ["guitar:backing", "backing", "guitar"],
    ]);
  });

  it("orders known instruments, aliases, and unknown targets while preserving stable manifest order", () => {
    const instrument = (target: string) => ({
      target,
      label: target,
      stems: [{ role: "backing" as const, path: `${target}.backing.mp3` }, { role: "target" as const, path: `${target}.mp3` }],
    });
    const tracks = buildTrackOptions({
      schema_version: "1.0", song_id: "0123456789ab", title: "曲", original: null,
      instruments: ["other-b", "vocal", "piano", "drums", "bass", "other-a", "guitar", "drum", "vocals"].map(instrument),
    });
    expect(tracks.filter(({ kind }) => kind === "target").map(({ instrumentTarget }) => instrumentTarget)).toEqual([
      "guitar", "bass", "drums", "drum", "piano", "vocal", "vocals", "other-b", "other-a",
    ]);
    expect(tracks.map(({ id }) => id)).toEqual([
      "guitar:target", "guitar:backing",
      "bass:target", "bass:backing",
      "drums:target", "drums:backing",
      "drum:target", "drum:backing",
      "piano:target", "piano:backing",
      "vocal:target", "vocal:backing",
      "vocals:target", "vocals:backing",
      "other-b:target", "other-b:backing",
      "other-a:target", "other-a:backing",
    ]);
  });

  it("accepts an empty shelf and returns no tracks for an empty manifest", () => {
    expect(isLibrary({ schema_version: "1.0", songs: [] })).toBe(true);
    const manifest = { schema_version: "1.0", song_id: "fedcba987654", title: "空", original: null, instruments: [] };
    expect(isManifest(manifest)).toBe(true);
    expect(buildTrackOptions(manifest)).toEqual([]);
  });

  it("shows an empty shelf when the initial library document does not exist", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    }));
    const api = new ApiClient({ fetch });

    await expect(api.libraryOrEmpty()).resolves.toEqual({ schema_version: "1.0", songs: [] });
    await expect(api.library()).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(api.manifest("missing-song")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/v1/library", expect.any(Object));
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/v1/library", expect.any(Object));
    expect(fetch).toHaveBeenNthCalledWith(3, "/api/v1/tracks/missing-song/manifest", expect.any(Object));
  });

  it("does not treat unrelated library 404 responses as an empty shelf", async () => {
    const api = new ApiClient({ fetch: async () => new Response(JSON.stringify({ error: { code: "OTHER_NOT_FOUND" } }), { status: 404 }) });
    await expect(api.libraryOrEmpty()).rejects.toMatchObject({ status: 404, code: "OTHER_NOT_FOUND" });
  });

  it("rejects malformed library and manifest shapes", () => {
    expect(isLibrary({ songs: "not-an-array" })).toBe(false);
    expect(isManifest({ song_id: "x", title: "x", original: null, instruments: [{ stems: null }] })).toBe(false);
  });
});

describe("PWA pan split tracks", () => {
  const stems = (target: string, roles: Array<"target" | "backing" | "left" | "right">) =>
    roles.map((role) => ({ role, path: role === "target" ? `${target}.mp3` : `${target}.${role}.mp3` }));
  const manifest = (instruments: ManifestInstrument[]): ManifestDocument => ({
    schema_version: "1.1", song_id: "0123456789ab", title: "曲", original: { path: "original.mp3" }, instruments,
  });

  it("orders only, without, L, and R tracks per instrument with media URLs", () => {
    const tracks = buildTrackOptions(manifest([
      { target: "bass", label: "ベース", pan_split: "single", stems: stems("bass", ["backing", "target"]) },
      { target: "guitar", label: "ギター", pan_split: "left_right", stems: stems("guitar", ["right", "left", "backing", "target"]) },
    ]));
    expect(tracks.map(({ id, label, url, kind, instrumentTarget }) => [id, label, url, kind, instrumentTarget])).toEqual([
      ["original", "原曲", "/api/v1/media/0123456789ab/original.mp3", "original", null],
      ["guitar:target", "ギターのみ", "/api/v1/media/0123456789ab/guitar.mp3", "target", "guitar"],
      ["guitar:backing", "ギターなし", "/api/v1/media/0123456789ab/guitar.backing.mp3", "backing", "guitar"],
      ["guitar:left", "L のみ", "/api/v1/media/0123456789ab/guitar.left.mp3", "left", "guitar"],
      ["guitar:right", "R のみ", "/api/v1/media/0123456789ab/guitar.right.mp3", "right", "guitar"],
      ["bass:target", "ベースのみ", "/api/v1/media/0123456789ab/bass.mp3", "target", "bass"],
      ["bass:backing", "ベースなし", "/api/v1/media/0123456789ab/bass.backing.mp3", "backing", "bass"],
    ]);
  });

  it("returns no L/R tracks when the stems are absent", () => {
    const tracks = buildTrackOptions(manifest([
      { target: "guitar", label: "ギター", pan_split: "left_right", stems: stems("guitar", ["target", "backing"]) },
    ]));
    expect(tracks.map(({ id }) => id)).toEqual(["original", "guitar:target", "guitar:backing"]);
  });

  it.each<[string, ManifestInstrument, PanSplitStatus]>([
    ["available", { target: "guitar", label: "ギター", pan_split: "left_right", stems: stems("guitar", ["target", "backing", "left", "right"]) }, { state: "available", reason: null }],
    ["not_sent", { target: "guitar", label: "ギター", pan_split: "left_right", stems: stems("guitar", ["target", "backing"]) }, { state: "not_sent", reason: "L のみ / R のみは Bunri Pocket へ送られていません。Bunri で再同期すると使えます。" }],
    ["single", { target: "guitar", label: "ギター", pan_split: "single", stems: stems("guitar", ["target", "backing"]) }, { state: "single", reason: "L/R に分かれていない曲です" }],
    ["unknown", { target: "guitar", label: "ギター", stems: stems("guitar", ["target", "backing"]) }, { state: "unknown", reason: null }],
  ])("reports the %s pan split state", (_name, instrument, expected) => {
    expect(panSplitStatus(instrument)).toEqual(expected);
  });

  it("accepts L/R roles and a known pan_split while rejecting unknown roles and non-string pan_split", () => {
    const valid = manifest([{ target: "guitar", label: "ギター", pan_split: "left_right", stems: stems("guitar", ["target", "backing", "left", "right"]) }]);
    expect(isManifest(valid)).toBe(true);
    expect(isManifest(manifest([{ target: "guitar", label: "ギター", stems: stems("guitar", ["target", "backing"]) }]))).toBe(true);
    expect(isManifest({ ...valid, instruments: [{ target: "guitar", label: "ギター", stems: [{ role: "center", path: "guitar.center.mp3" }] }] })).toBe(false);
    expect(isManifest({ ...valid, instruments: [{ target: "guitar", label: "ギター", pan_split: 1, stems: [] }] })).toBe(false);
    expect(isManifest({ ...valid, instruments: [{ target: "guitar", label: "ギター", pan_split: null, stems: [] }] })).toBe(false);
  });
});
