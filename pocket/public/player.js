export const MIN_RATE = 0.5;
export const MAX_RATE = 1;
export const RATE_STEP = 0.05;

/**
 * @typedef {{
 *   readonly currentTime: number,
 *   readonly duration: number,
 *   readonly paused: boolean,
 *   playbackRate: number,
 *   setCurrentTime(value: number): void,
 *   load(source: string, handlers: {metadata: () => void, seeked: () => void, error: () => void}): () => void,
 *   play(): Promise<void>,
 *   pause(): void,
 *   clear(): void,
 * }} MediaAdapter
 * @typedef {{a: number | null, b: number | null}} LoopPoints
 */

export class PlayerController {
  /** @param {MediaAdapter} media @param {{onChange?: () => void, onError?: () => void, onLoadedMetadata?: () => void, onPlayRejected?: () => void}} [callbacks] */
  constructor(media, callbacks = {}) {
    this.media = media;
    this.onChange = callbacks.onChange ?? (() => undefined);
    this.onError = callbacks.onError ?? (() => undefined);
    this.onLoadedMetadata = callbacks.onLoadedMetadata ?? (() => undefined);
    this.onPlayRejected = callbacks.onPlayRejected ?? (() => undefined);
    /** @type {LoopPoints} */
    this.loop = { a: null, b: null };
    this.source = null;
    /** @type {string | null} */
    this.songId = null;
    this.targetTime = 0;
    this.targetDuration = 0;
    this.positionReady = false;
    this.generation = 0;
    this.playGeneration = 0;
    this.playingIntent = false;
    /** @type {() => void} */
    this.cancelLoad = () => undefined;
  }

  /** @param {{url: string}} track @param {string} songId */
  selectTrack(track, songId) {
    ++this.playGeneration;
    const sameSong = this.songId === songId;
    const snapshot = {
      time: sameSong
        ? this.positionReady && finite(this.media.currentTime) ? this.media.currentTime : this.targetTime
        : 0,
      rate: normalizeRate(this.media.playbackRate),
      loop: { ...this.loop },
      duration: sameSong
        ? validDuration(this.media.duration) ? this.media.duration : this.targetDuration
        : 0,
    };
    if (!sameSong) this.loop = { a: null, b: null };
    else this.loop = snapshot.loop;
    this.songId = songId;
    this.source = track.url;
    this.targetTime = snapshot.time;
    this.targetDuration = snapshot.duration;
    this.positionReady = false;
    const generation = ++this.generation;
    let waitingForSeek = false;
    const finishPositionRestore = () => {
      if (generation !== this.generation || !waitingForSeek) return;
      waitingForSeek = false;
      this.positionReady = true;
      this.onChange();
      if (this.playingIntent) void this.play();
    };
    this.cancelLoad();
    this.cancelLoad = this.media.load(track.url, {
      metadata: () => {
        if (generation !== this.generation) return;
        const duration = validDuration(this.media.duration) ? this.media.duration : 0;
        this.targetDuration = duration;
        this.targetTime = clamp(this.targetTime, 0, duration);
        this.media.playbackRate = snapshot.rate;
        this.normalizeLoop(duration);
        waitingForSeek = true;
        if (this.media.currentTime === this.targetTime) {
          finishPositionRestore();
        } else {
          this.media.setCurrentTime(this.targetTime);
          this.onChange();
        }
        this.onLoadedMetadata();
      },
      seeked: finishPositionRestore,
      error: () => {
        if (generation === this.generation) this.onError();
      },
    });
    this.onChange();
  }

  async play() {
    const playGeneration = ++this.playGeneration;
    this.playingIntent = true;
    if (this.source !== null && !this.positionReady) {
      this.onChange();
      return;
    }
    try {
      await this.media.play();
    } catch {
      if (playGeneration !== this.playGeneration) return;
      this.playingIntent = false;
      this.media.pause();
      this.onPlayRejected();
    }
    if (playGeneration !== this.playGeneration) return;
    this.onChange();
  }

  pause() {
    ++this.playGeneration;
    this.playingIntent = false;
    this.media.pause();
    this.onChange();
  }

  handleEnded() {
    if (this.loop.a !== null && this.loop.b !== null) {
      // B が曲末にある場合、折り返しより先にメディアが停止することがある。
      // すでに再生中なら遅れて届いた ended のため、現在の再生を維持する。
      if (!this.media.paused) return;
      this.media.setCurrentTime(this.loop.a);
      if (this.playingIntent) void this.play();
      else this.onChange();
      return;
    }
    this.playingIntent = false;
    this.onChange();
  }

  handleDurationChange() {
    if (!this.positionReady) return;
    this.targetDuration = validDuration(this.media.duration) ? this.media.duration : 0;
    this.normalizeLoop(this.media.duration);
    this.onChange();
  }

  /** @param {number} value */
  seek(value) {
    if (!validDuration(this.media.duration)) return;
    this.targetTime = clamp(value, 0, this.media.duration);
    this.media.setCurrentTime(this.targetTime);
    this.onChange();
  }

  /** @param {number} value */
  setRate(value) {
    this.media.playbackRate = normalizeRate(value);
    this.onChange();
  }

  markA() {
    if (!validDuration(this.media.duration)) return false;
    const value = clamp(this.media.currentTime, 0, this.media.duration);
    this.loop.a = value;
    if (this.loop.b !== null && value >= this.loop.b) this.loop.b = null;
    this.onChange();
    return true;
  }

  markB() {
    if (!validDuration(this.media.duration) || this.loop.a === null) return false;
    const value = clamp(this.media.currentTime, 0, this.media.duration);
    if (value <= this.loop.a) return false;
    this.loop.b = value;
    this.onChange();
    return true;
  }

  clearLoop() {
    this.loop = { a: null, b: null };
    this.onChange();
  }

  tick() {
    if (!this.media.paused && this.loop.a !== null && this.loop.b !== null && this.media.currentTime >= this.loop.b) {
      this.media.setCurrentTime(this.loop.a);
    }
  }

  clear() {
    ++this.generation;
    ++this.playGeneration;
    this.cancelLoad();
    this.media.pause();
    this.playingIntent = false;
    this.media.clear();
    this.source = null;
    this.songId = null;
    this.targetTime = 0;
    this.targetDuration = 0;
    this.positionReady = false;
    this.loop = { a: null, b: null };
    this.onChange();
  }

  /** @param {number} duration */
  normalizeLoop(duration) {
    if (!validDuration(duration)) { this.loop = { a: null, b: null }; return; }
    if (this.loop.a === null) { this.loop = { a: null, b: null }; return; }
    const a = clamp(this.loop.a, 0, duration);
    if (this.loop.b === null) { this.loop = { a, b: null }; return; }
    const b = clamp(this.loop.b, 0, duration);
    this.loop = a < b ? { a, b } : { a: null, b: null };
  }

  get displayTime() {
    return this.positionReady && finite(this.media.currentTime) ? this.media.currentTime : this.targetTime;
  }

  get displayDuration() {
    return this.positionReady && validDuration(this.media.duration) ? this.media.duration : this.targetDuration;
  }
}

/** @param {number} value */
export function normalizeRate(value) {
  const clamped = clamp(finite(value) ? value : 1, MIN_RATE, MAX_RATE);
  return Number((Math.round(clamped / RATE_STEP) * RATE_STEP).toFixed(2));
}

/** @param {{preservesPitch?: boolean, webkitPreservesPitch?: boolean}} media */
export function enablePitchPreservation(media) {
  if ("preservesPitch" in media) {
    media.preservesPitch = true;
    return true;
  }
  if ("webkitPreservesPitch" in media) {
    media.webkitPreservesPitch = true;
    return true;
  }
  return false;
}

/** @param {number} value */
function validDuration(value) { return finite(value) && value > 0; }
/** @param {number} value */
function finite(value) { return Number.isFinite(value); }
/** @param {number} value @param {number} minimum @param {number} maximum */
function clamp(value, minimum, maximum) { return Math.min(maximum, Math.max(minimum, value)); }

export class AudioElementAdapter {
  /** @param {HTMLAudioElement} element */
  constructor(element) { this.element = element; }
  get currentTime() { return this.element.currentTime; }
  get duration() { return this.element.duration; }
  get paused() { return this.element.paused; }
  get playbackRate() { return this.element.playbackRate; }
  set playbackRate(value) { this.element.playbackRate = value; }
  /** @param {number} value */
  setCurrentTime(value) { this.element.currentTime = value; }
  /** @param {string} source @param {{metadata: () => void, seeked: () => void, error: () => void}} handlers */
  load(source, handlers) {
    const metadata = () => handlers.metadata();
    const seeked = () => handlers.seeked();
    const error = () => handlers.error();
    this.element.addEventListener("loadedmetadata", metadata, { once: true });
    this.element.addEventListener("seeked", seeked);
    this.element.addEventListener("error", error, { once: true });
    this.element.src = source;
    this.element.load();
    return () => {
      this.element.removeEventListener("loadedmetadata", metadata);
      this.element.removeEventListener("seeked", seeked);
      this.element.removeEventListener("error", error);
    };
  }
  async play() { await this.element.play(); }
  pause() { this.element.pause(); }
  clear() { this.element.removeAttribute("src"); this.element.load(); }
}
