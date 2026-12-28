import { describe, expect, it } from "vitest";
import { noMatchText, normalizeSearchText, searchSongTitles, searchTerms, songCountText } from "../../public/song-search.js";

describe("PWA song search normalization", () => {
  it("folds full-width and upper-case letters", () => {
    expect(normalizeSearchText("ＳＵＭＭＥＲ ＤＡＹＳ")).toBe("summer days");
    expect(normalizeSearchText("ＳＵＭＭＥＲ　ＤＡＹＳ")).toBe("summer days");
    expect(normalizeSearchText("Summer Rain (Live)")).toBe("summer rain (live)");
  });

  it("maps full-width and half-width katakana to hiragana", () => {
    expect(normalizeSearchText("カフェテラスの午後")).toBe("かふぇてらすの午後");
    expect(normalizeSearchText("ｶﾌｪ")).toBe("かふぇ");
    expect(normalizeSearchText("ｶﾞ")).toBe("が");
    expect(normalizeSearchText("が")).toBe("が");
  });

  it("maps the katakana that only have rarely used hiragana counterparts", () => {
    expect(normalizeSearchText("ヴァイオリン")).toBe("ゔぁいおりん");
    expect(normalizeSearchText("ヶ")).toBe("ゖ");
    expect(normalizeSearchText("ヵ")).toBe("ゕ");
    expect(normalizeSearchText("ヽヾ")).toBe("ゝゞ");
    expect(normalizeSearchText("ヷヸヹヺ")).toBe("ヷヸヹヺ");
  });

  it("keeps the long vowel mark and unifies its half-width form", () => {
    expect(normalizeSearchText("コーヒー")).toBe("こーひー");
    expect(normalizeSearchText("ｺｰﾋｰ")).toBe("こーひー");
  });

  it("decomposes ligatures and composes accents without removing them", () => {
    expect(normalizeSearchText("ﬁ")).toBe("fi");
    expect(normalizeSearchText("é")).toBe("é");
    expect(normalizeSearchText("Café")).toBe("café");
  });

  it("lower-cases without depending on the locale", () => {
    expect(normalizeSearchText("I")).toBe("i");
  });

  it("is idempotent", () => {
    const samples = [
      "ＳＵＭＭＥＲ ＤＡＹＳ", "Summer Rain (Live)", "カフェテラスの午後", "ｶﾌｪ", "ｶﾞ", "が", "か゛",
      "ヴァイオリン", "ヶヵヽヾ", "ヷヸヹヺ", "コーヒー", "ｺｰﾋｰ", "ﬁ", "é", "Café", "I", "İ", "ß", "㌀",
      " blue　moon ", "",
    ];
    for (const sample of samples) {
      const once = normalizeSearchText(sample);
      expect(normalizeSearchText(once)).toBe(once);
    }
  });
});

describe("PWA song search terms", () => {
  it("splits on half-width and full-width spaces and ignores the edges", () => {
    expect(searchTerms(" blue　moon ")).toEqual(["blue", "moon"]);
  });

  it("splits on tabs", () => {
    expect(searchTerms("Blue\tMoon")).toEqual(["blue", "moon"]);
  });

  it("returns no terms for empty and blank input", () => {
    expect(searchTerms("")).toEqual([]);
    expect(searchTerms("   ")).toEqual([]);
    expect(searchTerms("　\t ")).toEqual([]);
  });
});

describe("PWA song search matching", () => {
  const titles = ["ＳＵＭＭＥＲ ＤＡＹＳ", "Summer Rain (Live)", "カフェテラスの午後", "Blue Moon Shuffle"];

  it("matches titles regardless of width and case", () => {
    expect(searchSongTitles(titles, "summer")).toEqual({ active: true, matches: [true, true, false, false] });
    expect(searchSongTitles(titles, "ＳＵＭＭＥＲ").matches).toEqual([true, true, false, false]);
    expect(searchSongTitles(titles, "SUMMER").matches).toEqual([true, true, false, false]);
  });

  it("matches katakana titles from hiragana, katakana, and half-width katakana", () => {
    for (const query of ["かふぇ", "カフェ", "ｶﾌｪ"]) {
      expect(searchSongTitles(titles, query)).toEqual({ active: true, matches: [false, false, true, false] });
    }
  });

  it("requires every term and ignores their order", () => {
    for (const query of ["blue moon", "moon blue", "blue　moon", " blue moon ", "blue blue moon"]) {
      expect(searchSongTitles(titles, query)).toEqual({ active: true, matches: [false, false, false, true] });
    }
    expect(searchSongTitles(titles, "blue sun")).toEqual({ active: true, matches: [false, false, false, false] });
  });

  it("keeps voiced, small, and accented characters distinct", () => {
    expect(searchSongTitles(["バス"], "はす").matches).toEqual([false]);
    expect(searchSongTitles(["ラッキー"], "らつきー").matches).toEqual([false]);
    expect(searchSongTitles(["Café"], "cafe").matches).toEqual([false]);
    expect(searchSongTitles(["が"], "か゛").matches).toEqual([false]);
  });

  it("does not filter on empty or blank input", () => {
    for (const query of ["", "   ", "　"]) {
      const result = searchSongTitles(titles, query);
      expect(result.active).toBe(false);
      expect(result.matches).toEqual([true, true, true, true]);
      expect(result.matches).toHaveLength(titles.length);
    }
  });

  it("returns one result per title in the given order", () => {
    expect(searchSongTitles(["Blue Moon Shuffle", "カフェテラスの午後", "Blue Moon Shuffle"], "moon").matches).toEqual([true, false, true]);
    expect(searchSongTitles([], "moon")).toEqual({ active: true, matches: [] });
  });
});

describe("PWA song search copy", () => {
  it("formats the song count with and without a filter", () => {
    expect(songCountText(12, 12, false)).toBe("12 曲");
    expect(songCountText(12, 3, true)).toBe("12 曲中 3 曲");
    expect(songCountText(12, 0, true)).toBe("12 曲中 0 曲");
    expect(songCountText(1, 1, false)).toBe("1 曲");
  });

  it("quotes the trimmed input as typed when nothing matches", () => {
    expect(noMatchText("zzz")).toBe("「zzz」に合う曲はありません。");
    expect(noMatchText(" ＺＺＺ ")).toBe("「ＺＺＺ」に合う曲はありません。");
  });
});
