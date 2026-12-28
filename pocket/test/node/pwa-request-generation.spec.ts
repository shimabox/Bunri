import { describe, expect, it } from "vitest";
import { RequestGeneration } from "../../public/request-generation.js";

describe("PWA asynchronous request generations", () => {
  it("rejects a library response that completes after private state is cleared", () => {
    const library = new RequestGeneration();
    const beforeLogout = library.begin();
    library.invalidate();
    expect(library.isCurrent(beforeLogout)).toBe(false);
  });

  it("accepts only the latest overlapping library request", () => {
    const library = new RequestGeneration();
    const first = library.begin();
    const second = library.begin();
    expect(library.isCurrent(first)).toBe(false);
    expect(library.isCurrent(second)).toBe(true);
  });

  it("rejects an audio-error probe result after the selected track changes", () => {
    const track = new RequestGeneration();
    const probedTrack = track.begin();
    track.begin();
    expect(track.isCurrent(probedTrack)).toBe(false);
  });
});
