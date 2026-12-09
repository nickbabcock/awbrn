import { customAlphabet } from "#/vendor/nanoid.ts";
import { z } from "zod";

const MATCH_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
export const MATCH_ID_LENGTH = 13;
export const matchIdSchema = z
  .string()
  .length(MATCH_ID_LENGTH)
  .regex(/^[0-9a-z]+$/);
/**
 * What `getMatchFn` throws when the viewer may not see the match, or it does
 * not exist. A server function's error crosses to the page with only its
 * message, so this exact text is the signal the match page answers with a 404.
 */
export const MATCH_NOT_FOUND = "match not found";

const generateLowercaseMatchId = customAlphabet(MATCH_ID_ALPHABET, MATCH_ID_LENGTH);

export function generateMatchId(): string {
  return generateLowercaseMatchId();
}
