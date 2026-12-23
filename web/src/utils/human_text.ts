import { z } from "zod";

/**
 * Text a person writes for others to read: a match name, a map name, a reason a
 * player is shown. Any script and emoji are welcome. What a reader cannot see,
 * or what spills into the rows around it, is refused.
 */

/**
 * The most combining marks one character may carry. Real Tibetan syllables
 * reach five or six; text stacked to break a layout runs to dozens.
 */
export const HUMAN_TEXT_MAX_MARK_RUN = 8;

/** Controls, lone surrogates and private use: nothing a reader can see. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Co}]/u;

/** Format characters: bidi overrides and isolates, zero-width spaces, tags. */
const FORMAT = /\p{Cf}/u;

/** Persian words and emoji sequences need these between two characters. */
const JOINERS = new Set(["\u200C", "\u200D"]);

/**
 * Text pasted from a right-to-left page often carries these. Unlike an override
 * they cannot reorder a run, so they are dropped rather than refused.
 */
const DIRECTION_MARKS = /[\u200E\u200F\u061C]/gu;

/** Characters that draw as nothing but that Unicode files as letters, marks and symbols. */
const BLANKS = /\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3164|\uFFA0/u;

const MARK = /\p{M}/u;

const MARK_RUN = new RegExp(`\\p{M}{${HUMAN_TEXT_MAX_MARK_RUN + 1},}`, "u");

const READABLE = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

const WHITESPACE_RUN = /\s+/gu;

/**
 * Code points, except that a subdivision flag (England, Scotland, Wales) stays
 * whole: it is spelled with tag characters, which are refused anywhere else.
 */
const TOKENS = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|[\s\S]/gu;

function tokens(text: string): string[] {
  return text.match(TOKENS) ?? [];
}

function isFormat(token: string): boolean {
  return Array.from(token).length === 1 && FORMAT.test(token);
}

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
  min?: number;
  /** In UTF-16 units, as `maxLength` counts. */
  max: number;
}

/** Why the text cannot be used, or null when it can. Expects normalized text. */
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
 * Normalizes, then checks. The raw string is bounded first, so no work is spent
 * on an oversized one; the slack is for the whitespace normalizing removes.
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
 * Text from where these rules do not hold, such as an AWBW map's name, with what
 * they refuse dropped and the rest cut to fit. The result may be empty or have
 * nothing readable in it.
 */
export function fitHumanText(raw: string, max: number): string {
  const seen = tokens(normalizeHumanText(raw)).filter(
    (part) => !UNSEEN.test(part) && !BLANKS.test(part),
  );
  // Stray format characters go before marks are counted, or one between two
  // runs of marks would hide that they join up.
  let marks = 0;
  const shown = seen
    .filter((part, index) => !isFormat(part) || isKeptFormat(seen, index))
    .filter((part) => {
      marks = MARK.test(part) ? marks + 1 : 0;
      return marks <= HUMAN_TEXT_MAX_MARK_RUN;
    });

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
