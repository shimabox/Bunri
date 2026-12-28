export type ValidationCode = "UNSUPPORTED_SCHEMA_MAJOR" | "INVALID_DOCUMENT";

export interface ValidationResult<T> {
  ok: boolean;
  value?: T;
  code?: ValidationCode;
  issues?: string[];
}

export interface MediaAsset extends Record<string, unknown> {
  path: string;
  content_type: "audio/mpeg";
  bytes: number;
  sha256: string;
}

export type StemRole = "target" | "backing" | "left" | "right";
export type PanSplit = "left_right" | "single";

export interface Stem extends MediaAsset {
  role: StemRole;
}

export interface Instrument extends Record<string, unknown> {
  target: string;
  label: string;
  pan_split?: PanSplit;
  stems: Stem[];
}

export interface ManifestV1 extends Record<string, unknown> {
  schema_version: string;
  song_id: string;
  title: string;
  source: Record<string, unknown> & {
    algorithm: "sha1";
    digest: string;
    cache_key: string;
  };
  original: MediaAsset | null;
  instruments: Instrument[];
  updated_at: string;
}

export interface LibrarySong extends Record<string, unknown> {
  song_id: string;
  title: string;
  manifest: string;
  has_original: boolean;
  instruments: Array<Record<string, unknown> & { target: string; label: string }>;
  updated_at: string;
}

export interface LibraryV1 extends Record<string, unknown> {
  schema_version: string;
  updated_at: string;
  songs: LibrarySong[];
}

const SONG_ID = /^[0-9a-f]{12}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TARGET = /^[a-z][a-z0-9_]{0,31}$/;
const STEM_ROLES: readonly StemRole[] = ["target", "backing", "left", "right"];
const PAN_SPLITS: readonly PanSplit[] = ["left_right", "single"];
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function classifySchemaVersion(value: unknown): ValidationCode | undefined {
  if (typeof value !== "string" || !/^\d+\.\d+$/.test(value)) return "INVALID_DOCUMENT";
  return value.startsWith("1.") ? undefined : "UNSUPPORTED_SCHEMA_MAJOR";
}

export function validateManifest(value: unknown, routeSongId?: string): ValidationResult<ManifestV1> {
  const issues: string[] = [];
  if (!isRecord(value)) return invalid(["document must be an object"]);
  const versionCode = classifySchemaVersion(value.schema_version);
  if (versionCode) return { ok: false, code: versionCode, issues: ["unsupported or malformed schema_version"] };
  stringMatch(value.song_id, SONG_ID, "song_id", issues);
  nonEmpty(value.title, "title", issues);
  utc(value.updated_at, "updated_at", issues);
  if (routeSongId !== undefined && value.song_id !== routeSongId) issues.push("route song id differs from document");

  if (!isRecord(value.source)) {
    issues.push("source must be an object");
  } else {
    if (value.source.algorithm !== "sha1") issues.push("source.algorithm must be sha1");
    stringMatch(value.source.digest, SHA1, "source.digest", issues);
    stringMatch(value.source.cache_key, SONG_ID, "source.cache_key", issues);
    if (
      typeof value.song_id === "string" &&
      typeof value.source.digest === "string" &&
      typeof value.source.cache_key === "string" &&
      (value.source.cache_key !== value.song_id || value.source.digest.slice(0, 12) !== value.song_id)
    ) {
      issues.push("source identity fields disagree");
    }
  }

  if (value.original !== null) validateAsset(value.original, "original.mp3", "original", issues);
  if (!Array.isArray(value.instruments)) {
    issues.push("instruments must be an array");
  } else {
    const targets = new Set<string>();
    for (const [index, candidate] of value.instruments.entries()) {
      if (!isRecord(candidate)) {
        issues.push(`instruments[${index}] must be an object`);
        continue;
      }
      const target = candidate.target;
      if (typeof target !== "string" || !TARGET.test(target) || target === "original") {
        issues.push(`instruments[${index}].target is invalid`);
      } else if (targets.has(target)) {
        issues.push(`target ${target} is duplicated`);
      } else {
        targets.add(target);
      }
      nonEmpty(candidate.label, `instruments[${index}].label`, issues);
      const hasPanSplit = Object.hasOwn(candidate, "pan_split");
      if (hasPanSplit && !PAN_SPLITS.includes(candidate.pan_split as PanSplit)) {
        issues.push(`instruments[${index}].pan_split is invalid`);
      }
      if (!Array.isArray(candidate.stems) || (candidate.stems.length !== 2 && candidate.stems.length !== 4)) {
        issues.push(`instruments[${index}].stems must contain target and backing, optionally with left and right`);
        continue;
      }
      const roles = new Set<string>();
      let duplicated = false;
      for (const stem of candidate.stems) {
        if (!isRecord(stem) || !STEM_ROLES.includes(stem.role as StemRole)) {
          issues.push(`instruments[${index}] has an invalid stem role`);
          continue;
        }
        const role = stem.role as StemRole;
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
  return issues.length === 0 ? { ok: true, value: value as ManifestV1 } : invalid(issues);
}

export function validateLibrary(value: unknown): ValidationResult<LibraryV1> {
  const issues: string[] = [];
  if (!isRecord(value)) return invalid(["document must be an object"]);
  const versionCode = classifySchemaVersion(value.schema_version);
  if (versionCode) return { ok: false, code: versionCode, issues: ["unsupported or malformed schema_version"] };
  utc(value.updated_at, "updated_at", issues);
  if (!Array.isArray(value.songs)) {
    issues.push("songs must be an array");
  } else {
    const songIds = new Set<string>();
    for (const [index, song] of value.songs.entries()) {
      if (!isRecord(song)) {
        issues.push(`songs[${index}] must be an object`);
        continue;
      }
      stringMatch(song.song_id, SONG_ID, `songs[${index}].song_id`, issues);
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
        const targets = new Set<string>();
        for (const instrument of song.instruments) {
          if (!isRecord(instrument) || typeof instrument.target !== "string" || !TARGET.test(instrument.target) || instrument.target === "original") {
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
  return issues.length === 0 ? { ok: true, value: value as LibraryV1 } : invalid(issues);
}

function stemPath(target: unknown, role: StemRole): string {
  return role === "target" ? `${target}.mp3` : `${target}.${role}.mp3`;
}

function validateAsset(value: unknown, expectedPath: string, label: string, issues: string[]): void {
  if (!isRecord(value)) {
    issues.push(`${label} must be an object or null`);
    return;
  }
  if (value.path !== expectedPath || typeof value.path !== "string" || /[/\\]|\.\./.test(value.path)) issues.push(`${label}.path is invalid`);
  if (value.content_type !== "audio/mpeg") issues.push(`${label}.content_type is invalid`);
  if (!Number.isInteger(value.bytes) || (value.bytes as number) <= 0) issues.push(`${label}.bytes must be positive`);
  stringMatch(value.sha256, SHA256, `${label}.sha256`, issues);
}

function stringMatch(value: unknown, pattern: RegExp, label: string, issues: string[]): void {
  if (typeof value !== "string" || !pattern.test(value)) issues.push(`${label} is invalid`);
}

function nonEmpty(value: unknown, label: string, issues: string[]): void {
  if (typeof value !== "string" || value.length === 0) issues.push(`${label} must be a non-empty string`);
}

function utc(value: unknown, label: string, issues: string[]): void {
  if (typeof value !== "string" || !UTC.test(value) || Number.isNaN(Date.parse(value))) issues.push(`${label} must be RFC3339 UTC`);
}

function invalid<T>(issues: string[]): ValidationResult<T> {
  return { ok: false, code: "INVALID_DOCUMENT", issues };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
