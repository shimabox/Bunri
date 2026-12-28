/** @typedef {{active: boolean, matches: boolean[]}} SongSearchResult */

/**
 * Folds width, case, and katakana so titles and queries compare equal across those differences.
 * @param {string} text
 */
export function normalizeSearchText(text) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶヽヾ]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60));
}

/** @param {string} query @returns {string[]} */
export function searchTerms(query) {
  return normalizeSearchText(query).split(/\s+/).filter((term) => term !== "");
}

/** @param {readonly string[]} titles @param {string} query @returns {SongSearchResult} */
export function searchSongTitles(titles, query) {
  const terms = searchTerms(query);
  const matches = titles.map((title) => {
    const normalized = normalizeSearchText(title);
    return terms.every((term) => normalized.includes(term));
  });
  return { active: terms.length > 0, matches };
}

/** @param {number} total @param {number} matched @param {boolean} active */
export function songCountText(total, matched, active) {
  return active ? `${total} 曲中 ${matched} 曲` : `${total} 曲`;
}

/** @param {string} query */
export function noMatchText(query) {
  return `「${query.trim()}」に合う曲はありません。`;
}
