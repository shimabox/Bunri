import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("PWA assets", () => {
  it("defines the finalized Warm Music install metadata and PNG icon sizes", async () => {
    const manifest = JSON.parse(await readFile(new URL("../../public/manifest.webmanifest", import.meta.url), "utf8"));
    expect(manifest).toMatchObject({ name: "Bunri Pocket", short_name: "Bunri Pocket", lang: "ja", start_url: "/", scope: "/", display: "standalone", theme_color: "#743C54", background_color: "#FFF2E5" });
    expect(manifest.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(["192x192", "512x512"]);
    expect(manifest.icons.every((icon: { type: string }) => icon.type === "image/png")).toBe(true);
  });

  it("ships exact-size app icons and iOS metadata", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const dimensions = async (name: string) => {
      const png = await readFile(new URL(`../../public/${name}`, import.meta.url));
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      return [png.readUInt32BE(16), png.readUInt32BE(20)];
    };
    expect(await dimensions("icon-192.png")).toEqual([192, 192]);
    expect(await dimensions("icon-512.png")).toEqual([512, 512]);
    expect(await dimensions("apple-touch-icon.png")).toEqual([180, 180]);
    expect(html).toContain('<meta name="theme-color" content="#743C54">');
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes">');
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');
  });

  it("uses the SVG favicon and removes the brand tagline", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const favicon = await readFile(new URL("../../public/favicon.svg", import.meta.url), "utf8");
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    expect(html).not.toContain("音をほどいて、練習を近くに。");
    expect(html).not.toContain("<small>");
    for (const color of ["#743c54", "#fff2e5", "#e7674a", "#f3c45b"]) expect(favicon).toContain(color);
  });

  it("separates static track copy from grouped dynamic track choices", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(html).toMatch(/<fieldset id="track-options">\s*<legend>再生する音源<\/legend>\s*<div id="track-options-list" class="track-options-list"><\/div>/);
    expect(app).toContain('row.className = "track-instrument-row"');
    expect(app).toContain('label.className = `track-choice track-choice--${track.kind}`');
    expect(app.match(/trackOptionsList\.replaceChildren/g)).toHaveLength(2);
    expect(app).toContain('input.type = "radio"');
    expect(app).toContain('input.name = "track"');
  });

  it("groups instrument rows and explains unavailable L/R choices", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain("renderTracks(tracks, manifest);");
    const renderTracks = app.slice(app.indexOf("function renderTracks(tracks, manifest)"), app.indexOf("function trackChoice("));
    expect(renderTracks).toContain('row.setAttribute("role", "group");');
    expect(renderTracks).toContain('row.setAttribute("aria-label", instruments.get(target)?.label ?? target);');
    expect(renderTracks).toMatch(/const \{ state, reason \} = panSplitStatus\(instrument\);\s*if \(\(state !== "not_sent" && state !== "single"\) \|\| reason === null\) return;/);
    expect(renderTracks).toContain("note.id = noteId;");
    expect(renderTracks).toContain("note.textContent = reason;");
    const unavailable = renderTracks.slice(renderTracks.indexOf("function unavailableTrackChoice("));
    expect(unavailable).toContain("input.disabled = true;");
    expect(unavailable).toContain('input.setAttribute("aria-describedby", noteId);');
    expect(unavailable).toContain('input.name = "track-unavailable";');
    expect(unavailable).not.toContain('input.name = "track";');
    expect(app).toMatch(/const firstTrack = tracks\[0\];\s*if \(firstTrack !== undefined\) selectTrack\(firstTrack, song\.song_id\);/);
  });

  it("wraps L/R choices and reasons inside the instrument row on narrow screens", async () => {
    const styles = await readFile(new URL("../../public/styles.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.track-instrument-row \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    expect(styles).toContain(".track-choice--left, .track-choice--right {");
    expect(styles).toMatch(/\.track-choice--unavailable \{[^}]*color: var\(--muted\);[^}]*cursor: not-allowed;/);
    expect(styles).toMatch(/\.track-pan-split-note \{[^}]*grid-column: 1 \/ -1;[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/);
  });

  it("does not expose track deletion in the library or player", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const library = html.slice(html.indexOf('id="library-view"'), html.indexOf('id="player-view"'));
    const player = html.slice(html.indexOf('id="player-view"'), html.indexOf('id="settings-view"'));
    expect(library).not.toContain("delete-track-button");
    expect(library).not.toContain("この曲を削除");
    expect(player).not.toContain("delete-track-button");
    expect(player).not.toContain("この曲を削除");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).not.toContain("deleteTrack");
    expect(app).not.toContain("beginTrackDeletion");
  });

  it("styles track meaning and the three responsive player layouts without position-based colors", async () => {
    const styles = await readFile(new URL("../../public/styles.css", import.meta.url), "utf8");
    expect(styles).toContain(".track-choice--original { color: #3e342c; background: var(--sun); }");
    expect(styles).toContain(".track-choice--target { color: #fff; background: var(--coral); }");
    expect(styles).toContain(".track-choice--backing { color: #3e342c; background: var(--sage); }");
    expect(styles).toContain("--coral-soft: #f7bfae;");
    expect(styles).toContain(".track-choice--left, .track-choice--right { color: #3e342c; background: var(--coral-soft); }");
    expect(styles).not.toMatch(/\.track-choice[^\n{]*:nth-of-type/);
    expect(styles).toContain("grid-template-columns: repeat(2, minmax(0, 1fr));");
    expect(styles).toContain("@media (min-width: 48rem)");
    expect(styles).toContain("@media (min-width: 64rem)");
    expect(styles).toContain("grid-template-columns: repeat(2, 11.5rem);");
    expect(styles).toMatch(/body:has\(#player-view:not\(\[hidden\]\)\) \{[^}]*height: 100svh;[^}]*min-height: 0;[^}]*overflow: hidden;/);
    expect(styles).toMatch(/@media \(min-width: 48rem\) and \(max-width: 63\.999rem\) \{\s*body:has\(#player-view:not\(\[hidden\]\)\) \{ display: flex; flex-direction: column; \}/);
    expect(styles).not.toMatch(/body\s*\{[^}]*overflow:\s*hidden/);
    expect(styles).toMatch(/body:has\(#player-view:not\(\[hidden\]\)\) main \{[^}]*min-height: 0;[^}]*flex: 1 1 auto;/);
    expect(styles).toMatch(/body:has\(#player-view:not\(\[hidden\]\)\) #player-view \{[^}]*min-height: 0;[^}]*flex: 1;/);
    expect(styles).toMatch(/\.app-header \.secondary \{[\s\S]*?margin-top: auto;[\s\S]*?background: #fff;[\s\S]*?box-shadow:/);
  });

  it("uses the selected Warm Music palette and keeps time values monospace", async () => {
    const styles = await readFile(new URL("../../public/styles.css", import.meta.url), "utf8");
    for (const color of ["#743c54", "#e7674a", "#f3c45b", "#9aae8a", "#fff2e5"]) expect(styles).toContain(color);
    expect(styles).toMatch(/#time-output, #loop-output \{ font-family: ui-monospace/);
    expect(styles).toContain(".track-choice:has(input:checked)");
  });

  it("sets CSP and response hardening headers", async () => {
    const headers = await readFile(new URL("../../public/_headers", import.meta.url), "utf8");
    expect(headers).toContain("Content-Security-Policy:");
    expect(headers).toContain("frame-ancestors 'none'");
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    expect(headers).toContain("Referrer-Policy: no-referrer");
    expect(headers).toContain("X-Frame-Options: DENY");
  });

  it("keeps browsers on HTTPS for one year on every static response without covering subdomains or preloading", async () => {
    const headers = await readFile(new URL("../../public/_headers", import.meta.url), "utf8");
    const allPaths = /^\/\*\n((?:[ \t]+.*\n)+)/m.exec(headers)?.[1] ?? "";
    expect(allPaths.split("\n").map((line) => line.trim())).toContain("Strict-Transport-Security: max-age=31536000");
    expect(headers.match(/Strict-Transport-Security/gi)).toHaveLength(1);
    expect(headers).not.toMatch(/includeSubDomains|preload/i);
  });

  it("uses one audio element and no service worker registration", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const songSearch = await readFile(new URL("../../public/song-search.js", import.meta.url), "utf8");
    expect(html.match(/<audio\b/g)).toHaveLength(1);
    expect(`${html}\n${app}\n${songSearch}`).not.toMatch(/serviceWorker|localStorage|sessionStorage|indexedDB/i);
    expect(app).toContain("api.library()");
  });

  it("places the song search between the library heading and the song list without a form", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const library = html.slice(html.indexOf('id="library-view"'), html.indexOf('id="player-view"'));
    const position = (needle: string) => {
      const index = library.indexOf(needle);
      expect(index, needle).toBeGreaterThan(-1);
      return index;
    };
    expect(position('id="song-search"')).toBeGreaterThan(position('class="section-heading"'));
    expect(position('id="song-search"')).toBeLessThan(position('id="empty-library"'));
    expect(position('id="no-match"')).toBeGreaterThan(position('id="empty-library"'));
    expect(position('id="no-match"')).toBeLessThan(position('id="song-list"'));
    expect(library.slice(position('id="no-match"'), position('id="song-list"'))).toMatch(/<button id="clear-filter" class="secondary" type="button">絞り込みを解く<\/button>/);
    const input = library.match(/<input id="song-search-input"[^>]*>/)?.[0] ?? "";
    for (const attribute of [
      'type="search"', 'placeholder="曲名で探す"', 'aria-label="曲名で探す"', 'aria-controls="song-list"',
      'autocomplete="off"', 'autocapitalize="none"', 'spellcheck="false"', 'enterkeyhint="search"',
    ]) expect(input).toContain(attribute);
    const clear = library.match(/<button id="song-search-clear"[^>]*>/)?.[0] ?? "";
    expect(clear).toContain('type="button"');
    expect(clear).toContain('aria-label="入力を消す"');
    expect(clear).toMatch(/\shidden>$/);
    expect(library).toContain('id="song-search-announcer" class="visually-hidden" role="status" aria-live="polite" aria-atomic="true"');
    expect(library).toMatch(/<p id="song-count" class="song-count"><\/p>/);
    const icons = library.match(/<svg\b[^>]*>/g) ?? [];
    expect(icons).toHaveLength(2);
    for (const icon of icons) {
      expect(icon).toContain('aria-hidden="true"');
      expect(icon).toContain('focusable="false"');
    }
    expect(library).not.toContain("<form");
    expect(library).not.toMatch(/\sstyle=|data:/);
  });

  it("wires the song search to rendering, private-state clearing, IME keys, and the delayed announcement", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain('from "./song-search.js"');
    expect(app.match(/function clearPrivateState\(\)[\s\S]*?\n\}/)?.[0]).toContain("resetSongSearch()");
    const renderLibrary = app.slice(app.indexOf("function renderLibrary()"), app.indexOf("function applySongFilter()"));
    expect(renderLibrary).toContain("applySongFilter()");
    expect(renderLibrary).toContain("songSearch.hidden = songs.length === 0");
    expect(renderLibrary).toContain('if (songs.length === 0) songSearchInput.value = "";');
    expect(app).toContain('addEventListener("input", applySongFilter)');
    const compositionEnd = app.match(/songSearchInput\.addEventListener\("compositionend"[^\n]*/)?.[0] ?? "";
    expect(compositionEnd).toContain("compositionEndedAt = event.timeStamp");
    expect(compositionEnd).toContain("applySongFilter()");
    const keydown = app.slice(app.indexOf('songSearchInput.addEventListener("keydown"'), app.indexOf('songSearchClear.addEventListener("click"'));
    expect(keydown).toContain("event.isComposing");
    expect(keydown).toContain("event.keyCode === 229");
    expect(keydown).toContain("event.timeStamp - compositionEndedAt < COMPOSITION_SETTLE_MS");
    expect(keydown).toMatch(/event\.key === "Enter"\) \{ event\.preventDefault\(\); songSearchInput\.blur\(\); return; \}/);
    expect(keydown).toMatch(/event\.key === "Escape" && songSearchInput\.value !== ""\) \{ event\.preventDefault\(\); clearSongSearch\(\); songSearchInput\.focus\(\); \}/);
    expect(app).toContain('songSearchClear.addEventListener("click", () => { clearSongSearch(); songSearchInput.focus(); })');
    expect(app).toContain('clearFilterButton.addEventListener("click", () => { clearSongSearch(); songList.querySelector("button")?.focus(); })');
    const announcement = app.match(/function scheduleSearchAnnouncement\(text\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(announcement).toContain("window.clearTimeout(announceTimer)");
    expect(announcement).toContain("songSearchAnnouncer.textContent !== text");
  });

  it("does not persist the song search input in storage, cookies, or the URL", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const songSearch = await readFile(new URL("../../public/song-search.js", import.meta.url), "utf8");
    expect(`${app}\n${songSearch}`).not.toMatch(/serviceWorker|localStorage|sessionStorage|indexedDB/i);
    expect(`${app}\n${songSearch}`).not.toMatch(/document\.cookie|history\.pushState|history\.replaceState|URLSearchParams/);
    expect(songSearch).not.toMatch(/\bdocument\b|\bwindow\b/);
  });

  it("styles the song search without zooming on focus and leaves the song buttons unchanged", async () => {
    const styles = await readFile(new URL("../../public/styles.css", import.meta.url), "utf8");
    expect(styles).toMatch(/#song-search-input \{[^}]*font-size: 1rem;/);
    expect(styles).toMatch(/#song-search-input::-webkit-search-cancel-button[^{]*\{[^}]*display: none;/);
    expect(styles).toMatch(/\.song-count \{[^}]*font-variant-numeric: tabular-nums;/);
    expect(styles).toMatch(/\.no-match \{[^}]*background: #fff;[^}]*text-align: center;/);
    expect(styles).toMatch(/\.visually-hidden \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\);/);
    expect(styles).toContain([
      ".song-list button {",
      "  position: relative;",
      "  width: 100%;",
      "  padding: 1.15rem 3.5rem 1.15rem 1.2rem;",
      "  border-radius: 1.35rem;",
      "  color: var(--ink);",
      "  background: #fff;",
      "  box-shadow: inset 0 0 0 1px var(--line), 0 .35rem 1rem rgb(74 32 50 / 8%);",
      "  text-align: start;",
      "}",
      '.song-list button::after { position: absolute; top: 50%; right: 1.25rem; color: var(--coral); content: "♪"; font-size: 1.45rem; transform: translateY(-50%); }',
    ].join("\n"));
    expect(styles.match(/\.song-list button/g)).toHaveLength(2);
  });

  it("routes natural completion and duration changes through the player controller", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain('audio.addEventListener("ended", () => player.handleEnded())');
    expect(app).toContain('audio.addEventListener("durationchange", () => player.handleDurationChange())');
    expect(app).toContain('playButton.addEventListener("click", () => player.playingIntent ? player.pause() : void player.play())');
    expect(app).toContain('playButton.textContent = player.playingIntent ? "一時停止" : "再生"');
  });

  it("announces recoverable error messages through an assertive live region", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(html).toContain('id="error-message" role="alert" aria-live="assertive" aria-atomic="true"');
    expect(app).toMatch(/function showError[\s\S]*?show\("error"\);[\s\S]*?errorMessageElement\.textContent = errorMessage\(error\)/);
  });

  it("keeps header and main content inside landscape safe-area insets", async () => {
    const styles = await readFile(new URL("../../public/styles.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.app-header, main \{[\s\S]*?padding-inline: env\(safe-area-inset-left\) env\(safe-area-inset-right\)/);
    expect(styles).toMatch(/\.app-header \{[\s\S]*?padding-inline:[\s\S]*?env\(safe-area-inset-left\)[\s\S]*?env\(safe-area-inset-right\)/);
  });

  it("keeps recoverable manifest state, clears unplayable audio, and retains debug timing after navigation", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const loginStart = html.indexOf('id="login-view"');
    const timingPosition = html.indexOf('id="timing"');
    expect(timingPosition).toBeGreaterThan(-1);
    expect(timingPosition).toBeLessThan(loginStart);
    expect(app).toMatch(/if \(firstTrack !== undefined\)[\s\S]*?else \{[\s\S]*?player\.clear\(\)/);
    expect(app).toMatch(/else \{[\s\S]*?player\.clear\(\);\s*retryMedia\.hidden = true;\s*setLoopHint\(""\);\s*setPlayerHint\(""\);/);
    expect(app).toMatch(/function showError\([\s\S]*?retryAction = retry/);
    expect(app.match(/function showError\([\s\S]*?\n\}/)?.[0]).not.toContain("clearPrivateState");
  });

  it("connects request generations to logout-safe library loads and track-safe media probes", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toMatch(/const generation = libraryGeneration\.begin\(\)[\s\S]*?await api\.libraryOrEmpty\(request\.signal\)[\s\S]*?isCurrent\(generation\)/);
    expect(app.match(/function clearPrivateState\(\)[\s\S]*?\n\}/)?.[0]).toContain("libraryGeneration.invalidate()");
    expect(app).toMatch(/const probeGeneration = trackGeneration\.value[\s\S]*?await api\.library\(\)[\s\S]*?!trackGeneration\.isCurrent\(probeGeneration\)/);
  });

  it("renders a missing initial library as an empty shelf with sync guidance", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const loadLibrary = app.slice(app.indexOf("async function loadLibrary("), app.indexOf("function renderLibrary()"));
    expect(html).toContain("まだ曲がありません。PC の Bunri から同期すると、ここに曲が並びます。");
    expect(loadLibrary).toMatch(/await api\.libraryOrEmpty\(request\.signal\)[\s\S]*?renderLibrary\(\);\s*showLibrary\(\)/);
  });

  it("clears a recovered media error from the current metadata callback", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain('onLoadedMetadata: () => setPlayerHint(clearMediaErrorMessage(playerHint.textContent ?? ""))');
    expect(app).toContain("setPlayerHint(MEDIA_ERROR_MESSAGE)");
  });

  it("makes logout failures retryable before reporting completion", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const logout = app.slice(app.indexOf("async function logout()"), app.indexOf("async function loadLibrary()"));
    expect(logout).toMatch(/await api\.logout\(\)[\s\S]*?catch \(error\) \{\s*clearPrivateState\(\);\s*showError\(error, logout\);\s*return;\s*}/);
    expect(logout).toMatch(/}\s*clearPrivateState\(\);\s*showLogin\("この端末からログアウトしました。"\);/);
  });

  it("stops the previous audio before showing a recoverable manifest error", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const openSong = app.slice(app.indexOf("async function openSong(song)"), app.indexOf("function renderTracks(tracks, manifest)"));
    expect(openSong).toMatch(/catch \(error\)[\s\S]*?status === 401\) return;\s*player\.clear\(\);\s*showError\(error, async \(\) => openSong\(song\)\);/);
  });
});
