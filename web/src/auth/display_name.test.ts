import { describe, expect, it } from "vitest";
import { displayNameKey, displayNameProblem, displayNameSchema } from "./display_name.ts";

const accepts = (raw: string) => displayNameProblem(raw) === null;

describe("displayNameSchema", () => {
  it("stores plain letters, trimmed, with one space between words", () => {
    expect(displayNameSchema.parse("  Ｍａｘ   Strike ")).toBe("Max Strike");
  });

  it("takes letters, digits and separators", () => {
    expect(accepts("Sami_88")).toBe(true);
    expect(accepts("Grit-o.b")).toBe(true);
  });

  it("turns away names out of bounds or made of separators", () => {
    expect(accepts("a")).toBe(false);
    expect(accepts("a".repeat(21))).toBe(false);
    // Seven characters as sent, and more than twenty once they are plain.
    expect(accepts("\uFB03".repeat(7))).toBe(false);
    expect(accepts(" ".repeat(100_000) + "Max")).toBe(false);
    expect(accepts("--")).toBe(false);
    expect(accepts("Hawke 🦅")).toBe(false);
    expect(accepts("<b>Kanbei</b>")).toBe(false);
  });

  it.each([
    ["a zero-width space", "Max\u200BStrike"],
    ["a combining grapheme joiner", "Max\u034FStrike"],
    ["a variation selector", "Max\uFE0FStrike"],
    ["a right-to-left override", "Max\u202EStrike"],
    ["Hangul fillers", "\u3164\u115F\u1160\uFFA0"],
    ["stacked accents", "Max\u0301\u0302"],
    ["an accent on no letter", "Max \u0301Strike"],
    ["small capitals", "ᴀᴅᴍɪɴ"],
  ])("turns away %s", (_what, raw) => {
    expect(accepts(raw)).toBe(false);
  });

  it.each([
    ["accented Latin", "José Nuñez"],
    ["Vietnamese", "Nguyễn Việt"],
    ["Turkish", "Işık"],
    ["Cyrillic", "Жуков_88"],
    ["Greek", "Νίκος"],
    ["Japanese", "ガンダム さくら"],
    ["Korean", "김민수"],
    ["Korean, two characters long", "김구"],
    ["Chinese, two characters long", "王伟"],
    ["Hindi", "राम शर्मा"],
    ["Thai", "น้ำที่นี่"],
    ["Arabic", "محمّد ٣"],
  ])("takes a name in %s", (_what, raw) => {
    expect(displayNameProblem(raw)).toBeNull();
  });

  it.each([
    ["Cyrillic", "M\u0430x Strike"],
    ["Greek", "\u039Cax Strike"],
  ])("turns away Latin letters mixed with %s", (_what, raw) => {
    expect(accepts(raw)).toBe(false);
  });

  it.each([
    "Admin",
    "ad.min",
    "ADM1N",
    "rnoderator",
    "Moderators",
    "Site Admin",
    "Admin 1",
    "Mod2",
    "AWBRN Team",
    "Opponent",
    "Hard CPU",
    "Hard C.P.U",
  ])("keeps %s for the site", (name) => {
    expect(displayNameProblem(name)).toBe("That name is reserved");
  });

  it.each(["CPU Killer", "Modest", "Badminton", "Unknown Soldier", "Staffan"])(
    "takes %s, which only holds a reserved word",
    (name) => {
      expect(displayNameProblem(name)).toBeNull();
    },
  );
});

describe("displayNameKey", () => {
  it.each([
    ["case and separators", "Max Strike", "MAX._-strike"],
    ["width", "Max", "Ｍａｘ"],
    ["an accent", "José", "Jose"],
    ["an accent sent apart from its letter", "Jose\u0301", "José"],
    ["the case of a letter with two lower cases", "νικος.α", "ΝΙΚΟΣΑ"],
    ["the case of a dotted capital", "İpek", "ipek"],
    ["I, l and 1, and O and 0", "PIayer 1O", "player l0"],
    ["rn and m", "Harnmer", "Hammer"],
  ])("ignores %s", (_what, one, other) => {
    expect(displayNameKey(one)).toBe(displayNameKey(other));
  });

  it.each([
    ["a digit", "Player 2", "Player 3"],
    ["a mark Hindi needs", "राम", "रोम"],
    ["a mark Japanese needs", "かき", "かぎ"],
  ])("keeps apart names that differ by %s", (_what, one, other) => {
    expect(displayNameKey(one)).not.toBe(displayNameKey(other));
  });
});
