import { describe, expect, it } from "vitest";
import {
  fitHumanText,
  HUMAN_TEXT_MAX_MARK_RUN,
  humanTextProblem,
  humanTextSchema,
  normalizeHumanText,
} from "./human_text.ts";

function problem(raw: string, max = 20): string | null {
  return humanTextProblem(normalizeHumanText(raw), { max });
}

describe("normalizeHumanText", () => {
  it("composes, trims, and keeps one space between words", () => {
    expect(normalizeHumanText("  Cafe\u0301 \t\n  Duel  ")).toBe("Caf\u00e9 Duel");
    expect(normalizeHumanText("\u05E7\u05E8\u05D1\u200F 2")).toBe("\u05E7\u05E8\u05D1 2");
    expect(normalizeHumanText("\u061C\u0645\u0639\u200E")).toBe("\u0645\u0639");
    // JavaScript counts a byte order mark as whitespace.
    expect(normalizeHumanText("Du\uFEFFel")).toBe("Du el");
  });
});

describe("humanTextProblem", () => {
  it.each([
    ["accents", "Zo\u00eb's Crossing"],
    ["CJK", "\u5ddd\u306e\u6226\u3044"],
    ["Arabic", "\u0645\u0639\u0631\u0643\u0629 \u0627\u0644\u0646\u0647\u0631"],
    ["Hindi with stacked marks", "\u0958\u0947\u0902 \u0915\u0940"],
    ["emoji", "\u{1F525}\u{1F525}"],
    ["an emoji ZWJ sequence", "Team \u{1F469}\u200D\u{1F469}\u200D\u{1F467}"],
    ["a skin-tone emoji", "Duel \u{1F44D}\u{1F3FD}"],
    ["a keycap", "Round 1\uFE0F\u20E3"],
    ["a Persian word with a non-joiner", "\u0645\u06cc\u200C\u062e\u0648\u0627\u0647\u0645"],
    ["digits only", "1"],
    ["a flag", "\u{1F1FA}\u{1F1F8}"],
    [
      "subdivision flags",
      "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} vs \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    ],
    ["a Tibetan stack", "\u0F56\u0FB7\u0FB2\u0F71\u0F74\u0F7E"],
    ["Hebrew with a right-to-left mark", "\u05E7\u05E8\u05D1\u200F 2"],
  ])("accepts %s", (_, name) => {
    // A subdivision flag is 14 UTF-16 units, so these are checked at 80.
    expect(problem(name, 80)).toBeNull();
  });

  it.each([
    ["a right-to-left override", "Duel \u202Etxt.exe"],
    ["a bidi isolate", "Duel \u2066x\u2069"],
    ["a zero-width space", "Du\u200Bel"],
    ["a stray joiner", "Duel \u200D"],
    ["a control character", "Duel\u0007"],
    ["a private-use character", "Duel \uE000"],
    ["a Hangul filler", "\u3164"],
    ["a braille blank", "Duel \u2800"],
    ["a tag character", "Duel \u{E0041}"],
    ["tags with no cancel tag", "Duel \u{1F3F4}\u{E0067}\u{E0062}"],
    ["tags after something other than a black flag", "Duel x\u{E0067}\u{E0062}\u{E007F}"],
  ])("refuses %s", (_, name) => {
    expect(problem(name)).toBe("Remove the hidden or control characters");
  });

  it("refuses a combining mark stack and keeps a short one", () => {
    // NFC leaves this mark as it is: no precomposed letter takes it.
    const marks = (count: number) => "x" + "\u0350".repeat(count);
    expect(problem(marks(HUMAN_TEXT_MAX_MARK_RUN))).toBeNull();
    expect(problem(marks(HUMAN_TEXT_MAX_MARK_RUN + 1))).toBe(
      "Too many accent marks on one character",
    );
  });

  it("refuses text with nothing to read", () => {
    expect(problem("---")).toBe("Use at least one letter, number, or emoji");
    expect(problem("   ")).toBe("Required");
  });

  it("counts length after normalizing, as maxLength does", () => {
    expect(problem("x".repeat(20))).toBeNull();
    expect(problem("x".repeat(21))).toBe("20 characters at most");
    expect(problem(`  ${"x".repeat(20)}  `)).toBeNull();
    expect(humanTextProblem("ab", { min: 3, max: 20 })).toBe("3 characters at least");
  });
});

describe("humanTextSchema", () => {
  it("refuses an oversized string before normalizing it", () => {
    const result = humanTextSchema({ max: 20 }).safeParse(" ".repeat(20 * 4 + 1));
    expect(result.error?.issues[0]?.code).toBe("too_big");
  });
});

const ENGLAND = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
const FULL_STACK = `x${"\u0350".repeat(HUMAN_TEXT_MAX_MARK_RUN)}`;

describe("fitHumanText", () => {
  it.each([
    ["drops hidden characters", "\u200DTwin\u202E Fords\u200B", 80, "Twin Fords"],
    ["cuts to fit, with no space left at the end", "Burnt out and tired", 10, "Burnt out"],
    ["cuts a stack of marks short", `${FULL_STACK}\u0350\u0350`, 80, FULL_STACK],
    ["counts marks across what it drops", `${FULL_STACK}\u200B\u0350`, 80, FULL_STACK],
    ["never cuts an emoji in half", "\u{1F389}\u{1F389}", 3, "\u{1F389}"],
    ["never cuts a flag in half", `ab${ENGLAND}`, 10, "ab"],
    ["leaves no joiner at a cut", "ab\u{1F468}\u200D\u{1F469}", 5, "ab\u{1F468}"],
  ])("%s", (_, raw, max, fitted) => {
    expect(fitHumanText(raw, max)).toBe(fitted);
  });

  it.each([
    ["an emoji sequence", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467} Family Feud"],
    ["a Persian word with a non-joiner", "\u0645\u06cc\u200C\u062e\u0648\u0627\u0647\u0645"],
    ["a subdivision flag", `${ENGLAND} Derby`],
  ])("keeps %s", (_, name) => {
    expect(fitHumanText(name, 80)).toBe(name);
  });
});
