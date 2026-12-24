import { z } from "zod";
import { humanTextSchema } from "#/utils/human_text.ts";

/** Two, because many Chinese and Korean names are two characters long. */
export const DISPLAY_NAME_MIN_LENGTH = 2;
export const DISPLAY_NAME_MAX_LENGTH = 20;

/** How long a player waits between renaming themselves. */
export const DISPLAY_NAME_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Letters and digits of any language, with their marks, and the separators.
 * Phonetic letters (U+1D00 to U+1DBF) are left out, because their small capitals
 * spell "ᴀᴅᴍɪɴ". A name wholly in one script can still look like one in another.
 */
const ALLOWED = /^(?:[ _.-]|(?![\u1D00-\u1DBF])[\p{L}\p{Nd}][\p{Mn}\p{Mc}]*)+$/u;
/** What draws as nothing, some of which Unicode files with letters and marks. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
/** Marks that belong to a script, such as Hindi's vowels, are not `Inherited`. */
const STACKED_ACCENTS = /\p{Script=Inherited}{2}/u;
const LATIN = /\p{Script=Latin}/u;
const LATIN_LOOK_ALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
/** Accents, but not the marks that tell one Japanese letter from another. */
const ACCENTS = /(?![\u3099\u309A])\p{Script=Inherited}/gu;
const SEPARATORS = /[ _.-]/g;

export const DISPLAY_NAME_HINT = `${DISPLAY_NAME_MIN_LENGTH} to ${DISPLAY_NAME_MAX_LENGTH} letters, numbers, spaces, and _ . -`;

/** The name as it is stored and shown. */
export function normalizeDisplayName(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/\s+/g, " ");
}

/**
 * What uniqueness is checked on. It drops case, accents, separators and the
 * difference between characters that draw alike. It folds to upper case because
 * some letters, such as the Greek sigma, have more than one lower case.
 */
export function displayNameKey(name: string): string {
  return normalizeDisplayName(name)
    .toUpperCase()
    .normalize("NFD")
    .replace(ACCENTS, "")
    .replace(SEPARATORS, "")
    .replace(/RN/g, "M")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

const keysOf = (names: readonly string[]) => new Set(names.map(displayNameKey));

/** Refused wherever they stand in a name. */
const STAFF_WORDS = keysOf(["admin", "administrator", "mod", "moderator", "staff", "support"]);

/** Refused as whole names. The site labels a seat "Opponent" or "Unknown" itself. */
const SITE_NAMES = keysOf(["system", "opponent", "unknown"]);

const SITE_KEY = displayNameKey("awbrn");

/** Whether a word is a staff word, or its plural, or one with a number after it. */
function isStaffWord(word: string): boolean {
  const key = displayNameKey(word.replace(/\p{Nd}+$/u, ""));
  return STAFF_WORDS.has(key) || STAFF_WORDS.has(key.replace(/S$/, ""));
}

/**
 * The name is read whole as well as word by word, so "ad.min" is refused
 * and "Modest" is not. CPU seats are labeled "Hard CPU" and the like.
 */
function isReserved(name: string): boolean {
  const key = displayNameKey(name);
  return (
    SITE_NAMES.has(key) ||
    key.startsWith(SITE_KEY) ||
    key.endsWith("CPU") ||
    isStaffWord(name) ||
    name.split(SEPARATORS).some(isStaffWord)
  );
}

export const displayNameSchema = humanTextSchema({
  min: DISPLAY_NAME_MIN_LENGTH,
  max: DISPLAY_NAME_MAX_LENGTH,
})
  .transform(normalizeDisplayName)
  .pipe(
    z
      .string()
      .max(DISPLAY_NAME_MAX_LENGTH, `${DISPLAY_NAME_MAX_LENGTH} characters at most`)
      .regex(ALLOWED, "Use letters, numbers, spaces, and _ . -")
      .refine((name) => !INVISIBLE.test(name), "Remove the hidden characters")
      .refine((name) => !STACKED_ACCENTS.test(name), "Too many accent marks on one character")
      .refine(
        (name) => !(LATIN.test(name) && LATIN_LOOK_ALIKE.test(name)),
        "Latin letters can't be mixed with Cyrillic or Greek ones",
      )
      .refine((name) => !isReserved(name), "That name is reserved"),
  );

/** Why a name cannot be used, or null if it can. */
export function displayNameProblem(raw: string): string | null {
  const parsed = displayNameSchema.safeParse(raw);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? "Invalid name");
}
