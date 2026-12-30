const SONG_ID = /^[0-9a-f]{12}$/;
const TARGET = /^[a-z][a-z0-9_]{0,31}$/;

export function isSongId(value: string): boolean {
  return SONG_ID.test(value);
}

export function isTarget(value: string): boolean {
  return TARGET.test(value) && value !== "original";
}

export function mediaKey(songId: string, asset: string): string | undefined {
  if (!isSongId(songId) || /[/\\]|\.\./.test(asset)) return undefined;
  if (asset === "original.mp3") return `tracks/${songId}/${asset}`;
  const match = /^([a-z][a-z0-9_]{0,31})(\.(?:backing|left|right))?\.mp3$/.exec(asset);
  if (!match || !isTarget(match[1]!)) return undefined;
  return `tracks/${songId}/${asset}`;
}

export function manifestKey(songId: string): string | undefined {
  return isSongId(songId) ? `tracks/${songId}/manifest.json` : undefined;
}

export function trackPrefix(songId: string): string | undefined {
  return isSongId(songId) ? `tracks/${songId}/` : undefined;
}

export const AUTH_KEY = "_system/auth.json";
export const THROTTLE_KEY = "_system/login_throttle.json";
export const REAUTH_THROTTLE_KEY = "_system/reauth_throttle.json";
export const LIBRARY_KEY = "library.json";
