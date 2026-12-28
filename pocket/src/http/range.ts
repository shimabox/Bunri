export interface ByteRange { offset: number; length: number }

export function parseRange(value: string, total: number): ByteRange | undefined {
  if (!/^bytes=\d*-\d*$/.test(value) || value.includes(",")) return undefined;
  const [startText, endText] = value.slice(6).split("-") as [string, string];
  if (startText === "") {
    if (!/^\d+$/.test(endText)) return undefined;
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total <= 0) return undefined;
    const length = Math.min(suffix, total);
    return { offset: total - length, length };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return undefined;
  if (endText === "") return { offset: start, length: total - start };
  const end = Number(endText);
  if (!Number.isSafeInteger(end) || end < start) return undefined;
  return { offset: start, length: Math.min(end, total - 1) - start + 1 };
}

export function etagListMatches(value: string | null, etag: string): boolean {
  if (value === null) return false;
  if (value.trim() === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  return value.split(",").some((candidate) => normalize(candidate) === etag);
}
