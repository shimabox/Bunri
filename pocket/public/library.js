/** @typedef {{target: string, label: string}} LibraryInstrument */
/** @typedef {{song_id: string, title: string, instruments: LibraryInstrument[]}} LibrarySong */
/** @typedef {{schema_version: string, songs: LibrarySong[]}} LibraryDocument */
/** @typedef {"target" | "backing" | "left" | "right"} StemRole */
/** @typedef {{role: StemRole, path: string}} Stem */
/** @typedef {{target: string, label: string, pan_split?: string, stems: Stem[]}} ManifestInstrument */
/** @typedef {{schema_version: string, song_id: string, title: string, original: null | {path: string}, instruments: ManifestInstrument[]}} ManifestDocument */
/** @typedef {"original" | StemRole} TrackKind */
/** @typedef {{id: string, label: string, path: string, url: string, kind: TrackKind, instrumentTarget: string | null}} TrackOption */
/** @typedef {"available" | "not_sent" | "single" | "unknown"} PanSplitState */
/** @typedef {{state: PanSplitState, reason: string | null}} PanSplitStatus */

/** @type {readonly StemRole[]} */
const stemRoles = ["target", "backing", "left", "right"];
/** @type {readonly string[]} */
const panSplits = ["left_right", "single"];

export const PAN_SPLIT_TRACK_LABELS = Object.freeze({ left: "L のみ", right: "R のみ" });
export const PAN_SPLIT_SINGLE_REASON = "L/R に分かれていない曲です";
export const PAN_SPLIT_NOT_SENT_REASON = "L のみ / R のみは Bunri Pocket へ送られていません。Bunri で再同期すると使えます。";

const instrumentOrder = new Map([
  ["guitar", 0],
  ["bass", 1],
  ["drums", 2],
  ["drum", 2],
  ["piano", 3],
  ["vocals", 4],
  ["vocal", 4],
]);

/** @param {unknown} value @returns {value is LibraryDocument} */
export function isLibrary(value) {
  if (!record(value) || !Array.isArray(value.songs)) return false;
  return value.songs.every((song) => record(song) && typeof song.song_id === "string" && typeof song.title === "string" && Array.isArray(song.instruments)
    && song.instruments.every((instrument) => record(instrument) && typeof instrument.target === "string" && typeof instrument.label === "string"));
}

/** @param {unknown} value @returns {value is ManifestDocument} */
export function isManifest(value) {
  if (!record(value) || typeof value.song_id !== "string" || typeof value.title !== "string") return false;
  if (value.original !== null && (!record(value.original) || typeof value.original.path !== "string")) return false;
  if (!Array.isArray(value.instruments)) return false;
  return value.instruments.every(isManifestInstrument);
}

/**
 * Applies the same stem and pan_split rules as the Worker, so a contradictory
 * instrument is rejected before any L/R control is rendered.
 * @param {unknown} instrument
 */
function isManifestInstrument(instrument) {
  if (!record(instrument) || typeof instrument.target !== "string" || typeof instrument.label !== "string") return false;
  if (Object.hasOwn(instrument, "pan_split") && !panSplits.includes(instrument.pan_split)) return false;
  const stems = instrument.stems;
  if (!Array.isArray(stems) || (stems.length !== 2 && stems.length !== 4)) return false;
  if (!stems.every((stem) => record(stem) && stemRoles.includes(stem.role) && typeof stem.path === "string")) return false;
  const roles = new Set(stems.map((stem) => stem.role));
  if (roles.size !== stems.length || !roles.has("target") || !roles.has("backing")) return false;
  return (!roles.has("left") && !roles.has("right")) || instrument.pan_split === "left_right";
}

/** @param {ManifestDocument} manifest @returns {TrackOption[]} */
export function buildTrackOptions(manifest) {
  const tracks = [];
  if (manifest.original !== null) tracks.push(track(manifest.song_id, "original", "原曲", manifest.original.path, "original", null));
  const instruments = manifest.instruments
    .map((instrument, index) => ({ instrument, index, rank: instrumentOrder.get(instrument.target) ?? instrumentOrder.size }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index);
  for (const { instrument } of instruments) {
    for (const role of stemRoles) {
      const stem = instrument.stems.find((candidate) => candidate.role === role);
      if (stem !== undefined) {
        tracks.push(track(manifest.song_id, `${instrument.target}:${role}`, trackLabel(instrument.label, role), stem.path, role, instrument.target));
      }
    }
  }
  return tracks;
}

/**
 * Describes whether an instrument can offer the "L のみ / R のみ" tracks.
 * Instruments without `pan_split` predate the field and show no L/R controls.
 * @param {ManifestInstrument} instrument @returns {PanSplitStatus}
 */
export function panSplitStatus(instrument) {
  const roles = new Set(instrument.stems.map((stem) => stem.role));
  if (roles.has("left") && roles.has("right")) return { state: "available", reason: null };
  if (instrument.pan_split === "left_right") return { state: "not_sent", reason: PAN_SPLIT_NOT_SENT_REASON };
  if (instrument.pan_split === "single") return { state: "single", reason: PAN_SPLIT_SINGLE_REASON };
  return { state: "unknown", reason: null };
}

/** @param {string} instrumentLabel @param {StemRole} role */
function trackLabel(instrumentLabel, role) {
  if (role === "target") return `${instrumentLabel}のみ`;
  if (role === "backing") return `${instrumentLabel}なし`;
  return PAN_SPLIT_TRACK_LABELS[role];
}

/** @param {string} songId @param {string} id @param {string} label @param {string} path @param {TrackKind} kind @param {string | null} instrumentTarget */
function track(songId, id, label, path, kind, instrumentTarget) {
  return { id, label, path, url: `/api/v1/media/${encodeURIComponent(songId)}/${encodeURIComponent(path)}`, kind, instrumentTarget };
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
