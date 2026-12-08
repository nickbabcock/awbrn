import { describe, expect, it } from "vitest";
import {
  fitHumanText,
  HUMAN_TEXT_MAX_MARK_RUN,
  humanTextProblem,
  humanTextSchema,
  normalizeHumanText,
} from "./human_text.ts";

const schema = humanTextSchema({ max: 20 });

function problem(raw: string, max = 20): string | null {
  return humanTextProblem(normalizeHumanText(raw), { max });
}

describe("normalizeHumanText", () => {
  it("composes, trims, and keeps one space between words", () => {
    expect(normalizeHumanText("  Cafe\u0301 \t\n  Duel  ")).toBe("Caf\u00e9 Duel");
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
    ["digits only", "1v1"],
  ])("accepts %s", (_, name) => {
    expect(problem(name)).toBeNull();
  });

  it.each([
    ["a right-to-left override", "Duel \u202Etxt.exe"],
    ["a bidi isolate", "Duel \u2066x\u2069"],
    ["a zero-width space", "Du\u200Bel"],
    ["a stray joiner", "Duel \u200D"],
    ["a joiner at the start", "\u200DDuel"],
    ["a control character", "Duel\u0007"],
    ["a private-use character", "Duel \uE000"],
    ["a Hangul filler", "\u3164"],
    ["a braille blank", "Duel \u2800"],
    ["a tag character", "Duel \u{E0041}"],
  ])("refuses %s", (_, name) => {
    expect(problem(name)).toBe("Remove the hidden or control characters");
  });

  it("refuses a combining mark stack and keeps a short one", () => {
    // No precomposed letter takes these, so NFC leaves every mark in place.
    const marks = (count: number) => "x" + "\u0301\u0302\u0303\u0304\u0305\u0306".slice(0, count);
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
  it("stores the normalized form", () => {
    expect(schema.parse("  Cafe\u0301   Duel ")).toBe("Caf\u00e9 Duel");
  });

  it("refuses what the checks refuse", () => {
    expect(schema.safeParse("Duel \u202Etxt").success).toBe(false);
    expect(schema.safeParse("x".repeat(21)).success).toBe(false);
    expect(schema.safeParse("").success).toBe(false);
  });

  it("refuses an oversized string before normalizing it", () => {
    const result = schema.safeParse(" ".repeat(20 * 4 + 1));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.code).toBe("too_big");
  });
});

describe("fitHumanText", () => {
  it("drops what cannot be shown and cuts to fit", () => {
    expect(fitHumanText("Twin\u202E Fords\u200B", 80)).toBe("Twin Fords");
    expect(fitHumanText("Burnt out and too tired to dance", 10)).toBe("Burnt out");
    expect(fitHumanText("x\u0301\u0302\u0303\u0304\u0305\u0306", 80)).toBe(
      "x\u0301\u0302\u0303\u0304",
    );
    expect(fitHumanText("\u{1F389}\u{1F389}", 3)).toBe("\u{1F389}");
  });

  it("gives a name the checks accept", () => {
    const fitted = fitHumanText(`  ${"Long ".repeat(30)}\u2066`, 80);
    expect(humanTextProblem(fitted, { max: 80 })).toBeNull();
  });
});
