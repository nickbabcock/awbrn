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

/**
 * The most combining marks one character may carry.
 *
 * Tibetan stacks a consonant cluster and its vowel under one letter, and a
 * real syllable reaches five or six; Zalgo text runs to dozens. Eight leaves
 * room for every script while a stack stays within its own row. The number
 * is a judgment, not a standard.
 */
export const HUMAN_TEXT_MAX_MARK_RUN = 8;

/** Controls, lone surrogates and private use: nothing a reader can see. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Co}]/u;

/** Format characters: bidi overrides and isolates, zero-width spaces, tags. */
const FORMAT = /\p{Cf}/u;

/** Zero-width non-joiner and joiner, which shape the characters on each side. */
const JOINERS = new Set(["\u200C", "\u200D"]);

/**
 * Left-to-right, right-to-left and Arabic letter marks. Text pasted from a
 * right-to-left page often carries them. They set the direction of the
 * characters around them and cannot reorder a run the way an override does,
 * so normalizing drops them rather than refusing text a reader could not
 * tell apart from valid text.
 */
const DIRECTION_MARKS = /[\u200E\u200F\u061C]/gu;

/**
 * Letters and symbols that draw as nothing. Unicode files them with ordinary
 * letters and marks, so the categories above let them through.
 */
const BLANKS = /\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3164|\uFFA0/u;

const MARK = /\p{M}/u;

const MARK_RUN = new RegExp(`\\p{M}{${HUMAN_TEXT_MAX_MARK_RUN + 1},}`, "u");

/** Something a reader can see and read: a letter, a digit, an emoji or a flag. */
const READABLE = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

const WHITESPACE_RUN = /\s+/gu;

/**
 * The text split into code points, except that a subdivision flag (England,
 * Scotland, Wales) stays whole: a black flag, tag letters, and a cancel tag.
 * Tag characters are format characters, and this is the one place they are
 * kept.
 */
const TOKENS = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|[\s\S]/gu;

function tokens(text: string): string[] {
  return text.match(TOKENS) ?? [];
}

function isFormat(token: string): boolean {
  return Array.from(token).length === 1 && FORMAT.test(token);
}

/** A format character is kept only when it is a joiner between two characters it can join. */
function isKeptFormat(parts: readonly string[], index: number): boolean {
  if (!JOINERS.has(parts[index]!)) return false;
  const joins = (neighbor: string | undefined) =>
    neighbor !== undefined && neighbor !== " " && !isFormat(neighbor);
  return joins(parts[index - 1]) && joins(parts[index + 1]);
}

/** The text as it is stored and shown: NFC, trimmed, one space between words. */
export function normalizeHumanText(raw: string): string {
  return raw.normalize("NFC").replace(DIRECTION_MARKS, "").replace(WHITESPACE_RUN, " ").trim();
}

function hasStrayFormatCharacter(text: string): boolean {
  const parts = tokens(text);
  return parts.some((part, index) => isFormat(part) && !isKeptFormat(parts, index));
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
 * named after its map: what cannot be shown is dropped, joiners that join and
 * whole flags are kept, and the rest is cut to fit. The result may still be
 * empty, so it is checked like any other entry.
 */
export function fitHumanText(raw: string, max: number): string {
  const kept: string[] = [];
  let marks = 0;
  for (const part of tokens(normalizeHumanText(raw))) {
    if (UNSEEN.test(part) || BLANKS.test(part)) continue;
    marks = MARK.test(part) ? marks + 1 : 0;
    if (marks > HUMAN_TEXT_MAX_MARK_RUN) continue;
    kept.push(part);
  }
  const shown = kept.filter((part, index) => !isFormat(part) || isKeptFormat(kept, index));

  const fitted: string[] = [];
  let length = 0;
  for (const part of shown) {
    if (length + part.length > max) break;
    fitted.push(part);
    length += part.length;
  }
  // A cut can leave a joiner with nothing after it to join.
  while (fitted.length > 0 && isFormat(fitted.at(-1)!)) fitted.pop();
  return normalizeHumanText(fitted.join(""));
}
