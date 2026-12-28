import { describe, expect, it, vi } from "vitest";
import { enablePitchPreservation, MAX_RATE, MIN_RATE, PlayerController, RATE_STEP } from "../../public/player.js";

class FakeMedia {
  currentTime = 0;
  duration = 120;
  paused = true;
  playbackRate = 1;
  source = "";
  rejectPlay = false;
  playCalls = 0;
  loads: Array<{ metadata(): void; seeked(): void; error(): void; cancelled: boolean }> = [];
  setCurrentTime(value: number) { this.currentTime = value; }
  load(source: string, handlers: { metadata(): void; seeked(): void; error(): void }) {
    this.source = source;
    this.currentTime = 0;
    this.paused = true;
    const entry = { ...handlers, cancelled: false };
    this.loads.push(entry);
    return () => { entry.cancelled = true; };
  }
  async play() { this.playCalls += 1; if (this.rejectPlay) throw new Error("blocked"); this.paused = false; }
  pause() { this.paused = true; }
  clear() { this.source = ""; this.currentTime = 0; }
}

class DeferredPlayMedia extends FakeMedia {
  plays: Array<{ resolve(): void; reject(): void }> = [];
  play() {
    return new Promise<void>((resolve, reject) => {
      this.plays.push({
        resolve: () => { this.paused = false; resolve(); },
        reject: () => reject(new DOMException("aborted", "AbortError")),
      });
    });
  }
}

describe("PWA player controller", () => {
  it("preserves time, rate, and valid AB points when switching tracks", () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    media.currentTime = 80;
    media.playbackRate = .75;
    player.loop = { a: 20, b: 70 };
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.duration = Number.NaN;
    player.handleDurationChange();
    media.duration = 60;
    media.loads[1]!.metadata();
    media.loads[1]!.seeked();
    expect(media.currentTime).toBe(60);
    expect(media.playbackRate).toBe(.75);
    expect(player.loop).toEqual({ a: 20, b: 60 });
  });

  it("clears AB when changing songs and ignores stale load callbacks", () => {
    const media = new FakeMedia();
    const changed = vi.fn();
    const player = new PlayerController(media, { onChange: changed });
    player.selectTrack({ url: "/one.mp3" }, "song-1");
    media.loads[0]!.metadata();
    media.currentTime = 48;
    player.loop = { a: 2, b: 8 };
    player.selectTrack({ url: "/two.mp3" }, "song-2");
    expect(media.loads[0]!.cancelled).toBe(true);
    const calls = changed.mock.calls.length;
    media.loads[0]!.metadata();
    expect(changed).toHaveBeenCalledTimes(calls);
    media.loads[1]!.metadata();
    expect(media.currentTime).toBe(0);
    expect(player.loop).toEqual({ a: null, b: null });
  });

  it("keeps the target position visible and resumes only after seeking completes", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    await player.play();
    media.currentTime = 12;
    player.selectTrack({ url: "/two.mp3" }, "song");
    expect(media.currentTime).toBe(0);
    expect(player.positionReady).toBe(false);
    expect(player.displayTime).toBe(12);
    expect(player.displayDuration).toBe(120);
    media.loads[1]!.metadata();
    await Promise.resolve();
    expect(media.currentTime).toBe(12);
    expect(player.positionReady).toBe(false);
    expect(player.displayTime).toBe(12);
    expect(media.playCalls).toBe(1);
    expect(media.paused).toBe(true);
    media.loads[1]!.seeked();
    await Promise.resolve();
    expect(player.positionReady).toBe(true);
    expect(media.playCalls).toBe(2);
    expect(media.paused).toBe(false);
  });

  it("preserves playing intent and target time across consecutive switches while metadata is loading", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    await player.play();
    media.currentTime = 12;
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.paused = true;
    player.selectTrack({ url: "/three.mp3" }, "song");
    media.loads[1]!.seeked();
    await Promise.resolve();
    expect(media.playCalls).toBe(1);
    media.loads[2]!.metadata();
    await Promise.resolve();
    expect(media.source).toBe("/three.mp3");
    expect(media.currentTime).toBe(12);
    expect(media.paused).toBe(true);
    media.loads[2]!.seeked();
    await Promise.resolve();
    expect(media.paused).toBe(false);
  });

  it("does not resume when paused while a replacement position is pending", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    await player.play();
    media.currentTime = 12;
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.loads[1]!.metadata();
    player.pause();
    media.loads[1]!.seeked();
    await Promise.resolve();
    expect(player.positionReady).toBe(true);
    expect(player.playingIntent).toBe(false);
    expect(media.playCalls).toBe(1);
    expect(media.paused).toBe(true);
  });

  it("does not resume after pending position restoration is cleared", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    await player.play();
    media.currentTime = 12;
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.loads[1]!.metadata();
    player.clear();
    media.loads[1]!.seeked();
    await Promise.resolve();
    expect(player.positionReady).toBe(false);
    expect(player.playingIntent).toBe(false);
    expect(media.playCalls).toBe(1);
    expect(media.paused).toBe(true);
    expect(media.source).toBe("");
  });

  it("defers an explicit play request until a replacement position is ready", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    media.currentTime = 12;
    player.selectTrack({ url: "/two.mp3" }, "song");
    await player.play();
    expect(media.playCalls).toBe(0);
    media.loads[1]!.metadata();
    expect(media.playCalls).toBe(0);
    media.loads[1]!.seeked();
    await Promise.resolve();
    expect(media.playCalls).toBe(1);
    expect(media.paused).toBe(false);
  });

  it("does not resume another song after playback ends naturally", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song-1");
    media.loads[0]!.metadata();
    await player.play();
    media.paused = true;
    player.handleEnded();
    player.selectTrack({ url: "/two.mp3" }, "song-2");
    media.loads[1]!.metadata();
    await Promise.resolve();
    expect(media.paused).toBe(true);
  });

  it("releases playing intent and notifies after natural completion", async () => {
    const media = new FakeMedia();
    const changed = vi.fn();
    const player = new PlayerController(media, { onChange: changed });
    player.selectTrack({ url: "/one.mp3" }, "song-1");
    media.loads[0]!.metadata();
    await player.play();
    media.paused = true;
    player.handleEnded();
    expect(player.playingIntent).toBe(false);
    expect(changed).toHaveBeenCalled();
  });

  it("keeps playing intent when ended arrives after an AB rewind at the media end", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song-1");
    media.loads[0]!.metadata();
    media.currentTime = 100;
    expect(player.markA()).toBe(true);
    media.currentTime = 120;
    expect(player.markB()).toBe(true);
    await player.play();
    player.tick();
    expect(media.currentTime).toBe(100);
    player.handleEnded();
    expect(player.playingIntent).toBe(true);
    player.selectTrack({ url: "/two.mp3" }, "song-2");
    media.paused = true;
    media.loads[1]!.metadata();
    await Promise.resolve();
    expect(media.paused).toBe(false);
  });

  it("restarts playback from A when playback stops at the end with AB points set", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song-1");
    media.loads[0]!.metadata();
    media.currentTime = 100;
    expect(player.markA()).toBe(true);
    media.currentTime = 120;
    expect(player.markB()).toBe(true);
    await player.play();
    expect(media.playCalls).toBe(1);
    media.paused = true;
    player.handleEnded();
    expect(media.currentTime).toBe(100);
    expect(player.playingIntent).toBe(true);
    await Promise.resolve();
    expect(media.playCalls).toBe(2);
    expect(media.paused).toBe(false);
  });

  it("enforces AB boundaries and loops from B to A only while playing", async () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    media.currentTime = 10;
    expect(player.markB()).toBe(false);
    expect(player.markA()).toBe(true);
    media.currentTime = 9;
    expect(player.markB()).toBe(false);
    media.currentTime = 20;
    expect(player.markB()).toBe(true);
    await player.play();
    media.currentTime = 20;
    player.tick();
    expect(media.currentTime).toBe(10);
  });

  it("clamps a partial A point when a replacement track is shorter", () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    player.loop = { a: 100, b: null };
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.duration = 30;
    media.loads[1]!.metadata();
    expect(player.loop).toEqual({ a: 30, b: null });
  });

  it("renormalizes AB points when duration becomes shorter after metadata", () => {
    const media = new FakeMedia();
    const player = new PlayerController(media);
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    player.loop = { a: 20, b: 70 };
    media.duration = 60;
    player.handleDurationChange();
    expect(player.loop).toEqual({ a: 20, b: 60 });
  });

  it("handles play rejection without an unhandled playing state", async () => {
    const media = new FakeMedia();
    media.rejectPlay = true;
    const rejected = vi.fn();
    const player = new PlayerController(media, { onPlayRejected: rejected });
    await player.play();
    expect(media.paused).toBe(true);
    expect(rejected).toHaveBeenCalledOnce();
  });

  it("ignores an obsolete play rejection after a track switch", async () => {
    const media = new DeferredPlayMedia();
    const rejected = vi.fn();
    const player = new PlayerController(media, { onPlayRejected: rejected });
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    const obsoletePlay = player.play();
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.loads[1]!.metadata();
    media.plays[1]!.resolve();
    await Promise.resolve();
    media.plays[0]!.reject();
    await obsoletePlay;
    expect(player.playingIntent).toBe(true);
    expect(media.paused).toBe(false);
    expect(rejected).not.toHaveBeenCalled();
  });

  it("ignores an obsolete play rejection after player state is cleared", async () => {
    const media = new DeferredPlayMedia();
    const changed = vi.fn();
    const rejected = vi.fn();
    const player = new PlayerController(media, { onChange: changed, onPlayRejected: rejected });
    const obsoletePlay = player.play();
    player.clear();
    const changesAfterClear = changed.mock.calls.length;
    media.plays[0]!.reject();
    await obsoletePlay;
    expect(player.playingIntent).toBe(false);
    expect(media.paused).toBe(true);
    expect(rejected).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(changesAfterClear);
  });

  it("ignores a pending play rejection after playback is paused", async () => {
    const media = new DeferredPlayMedia();
    const changed = vi.fn();
    const rejected = vi.fn();
    const player = new PlayerController(media, { onChange: changed, onPlayRejected: rejected });
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    const obsoletePlay = player.play();
    player.pause();
    const changesAfterPause = changed.mock.calls.length;
    media.plays[0]!.reject();
    await obsoletePlay;
    expect(player.playingIntent).toBe(false);
    expect(media.paused).toBe(true);
    expect(rejected).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(changesAfterPause);
  });

  it("does not let a pre-pause play rejection stop a later play attempt", async () => {
    const media = new DeferredPlayMedia();
    const rejected = vi.fn();
    const player = new PlayerController(media, { onPlayRejected: rejected });
    player.selectTrack({ url: "/one.mp3" }, "song");
    media.loads[0]!.metadata();
    const obsoletePlay = player.play();
    player.pause();
    const currentPlay = player.play();
    media.plays[1]!.resolve();
    await currentPlay;
    media.plays[0]!.reject();
    await obsoletePlay;
    expect(player.playingIntent).toBe(true);
    expect(media.paused).toBe(false);
    expect(rejected).not.toHaveBeenCalled();
  });

  it("reports metadata only for the current source", () => {
    const media = new FakeMedia();
    const loaded = vi.fn();
    const player = new PlayerController(media, { onLoadedMetadata: loaded });
    player.selectTrack({ url: "/one.mp3" }, "song");
    player.selectTrack({ url: "/two.mp3" }, "song");
    media.loads[0]!.metadata();
    expect(loaded).not.toHaveBeenCalled();
    media.loads[1]!.metadata();
    expect(loaded).toHaveBeenCalledOnce();
  });

  it("uses the required speed range and pitch-preservation branches", () => {
    expect([MIN_RATE, MAX_RATE, RATE_STEP]).toEqual([.5, 1, .05]);
    const standard = { preservesPitch: false } as HTMLMediaElement;
    expect(enablePitchPreservation(standard)).toBe(true);
    expect(standard.preservesPitch).toBe(true);
    const prefixed = { webkitPreservesPitch: false } as HTMLMediaElement & { webkitPreservesPitch: boolean };
    expect(enablePitchPreservation(prefixed)).toBe(true);
    expect(prefixed.webkitPreservesPitch).toBe(true);
    expect(enablePitchPreservation({} as HTMLMediaElement)).toBe(false);
  });
});
