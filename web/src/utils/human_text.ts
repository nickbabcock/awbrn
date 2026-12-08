import { z } from "zod";

/**
 * Text a person writes for other people to read: a match name, a map name, a
 * reason a player is shown.
 *
 * Such text is shown in lists next to other people's, so it is held to what
 * can be read there. It is put in one form (NFC, trimmed, one space between
 * words) and refused when it carries something a reader cannot see: control
 * and format characters (bidi overrides, zero-width spaces), blank letters,
 * or a stack of combining marks that spills into the rows around it. Any
 * script is welcome, and so are emoji: joiners stay where they join two
 * characters, which is what an emoji sequence or a Persian word needs.
 *
 * Display names have their own, narrower rules in `auth/display_name.ts`.
 */

/** The most combining marks one character may carry. */
export const HUMAN_TEXT_MAX_MARK_RUN = 4;

/** Controls, lone surrogates and private use: nothing a reader can see. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Co}]/u;

/** Format characters: bidi overrides and isolates, zero-width spaces, tags. */
const FORMAT = /\p{Cf}/u;

/** Zero-width non-joiner and joiner, which shape the characters on each side. */
const JOINERS = new Set(["\u200C", "\u200D"]);

/**
 * Letters and symbols that draw as nothing. Unicode files them with ordinary
 * letters and marks, so the categories above let them through.
 */
const BLANKS = /\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3164|\uFFA0/u;

const MARK = /\p{M}/u;

const MARK_RUN = new RegExp(`\\p{M}{${HUMAN_TEXT_MAX_MARK_RUN + 1},}`, "u");

/** Something a reader can see and read: a letter, a digit or an emoji. */
const READABLE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

const WHITESPACE_RUN = /\s+/gu;

/** The text as it is stored and shown: NFC, trimmed, one space between words. */
export function normalizeHumanText(raw: string): string {
  return raw.normalize("NFC").replace(WHITESPACE_RUN, " ").trim();
}

/** A joiner is only kept between two characters it can join. */
function hasStrayFormatCharacter(text: string): boolean {
  const characters = Array.from(text);
  return characters.some((character, index) => {
    if (!FORMAT.test(character)) return false;
    if (!JOINERS.has(character)) return true;
    const before = characters[index - 1];
    const after = characters[index + 1];
    const joins = (neighbor: string | undefined) =>
      neighbor !== undefined && neighbor !== " " && !FORMAT.test(neighbor);
    return !joins(before) || !joins(after);
  });
}

export interface HumanTextLimits {
  /** The fewest characters, after normalizing. Defaults to 1. */
  min?: number;
  /** The most characters, after normalizing, in UTF-16 units as `maxLength` counts. */
  max: number;
}

/**
 * Why the text cannot be used, or null when it can. Expects text that
 * `normalizeHumanText` has already put in form, which is what a form passes
 * after reading its field.
 */
export function humanTextProblem(text: string, { min = 1, max }: HumanTextLimits): string | null {
  if (text.length === 0) return "Required";
  if (text.length < min) return `${min} characters at least`;
  if (text.length > max) return `${max} characters at most`;
  if (UNSEEN.test(text) || BLANKS.test(text) || hasStrayFormatCharacter(text)) {
    return "Remove the hidden or control characters";
  }
  if (MARK_RUN.test(text)) return "Too many accent marks on one character";
  if (!READABLE.test(text)) return "Use at least one letter, number, or emoji";
  return null;
}

/**
 * A schema for human text that normalizes and then checks it. The raw string
 * is bounded first, so an oversized value is refused before any work is
 * spent on it; the slack is for the whitespace normalizing removes.
 */
export function humanTextSchema(limits: HumanTextLimits) {
  return z
    .string()
    .max(limits.max * 4, `${limits.max} characters at most`)
    .transform(normalizeHumanText)
    .superRefine((text, context) => {
      const problem = humanTextProblem(text, limits);
      if (problem !== null) context.addIssue({ code: "custom", message: problem });
    });
}

/**
 * Text a form can start from when it borrows another name, such as a match
 * named after its map: what cannot be shown is dropped and the rest is cut to
 * fit. The result may still be empty, so it is checked like any other entry.
 */
export function fitHumanText(raw: string, max: number): string {
  let fitted = "";
  let marks = 0;
  for (const character of normalizeHumanText(raw)) {
    if (UNSEEN.test(character) || BLANKS.test(character) || FORMAT.test(character)) continue;
    marks = MARK.test(character) ? marks + 1 : 0;
    if (marks > HUMAN_TEXT_MAX_MARK_RUN) continue;
    if (fitted.length + character.length > max) break;
    fitted += character;
  }
  return normalizeHumanText(fitted);
}
