import type { MatchSetup, UnseededMatchSetup } from "./schemas";

/**
 * The bytes in a match's secret seed: a 64-bit number its luck comes from, and
 * another its server-played seats decide from.
 */
export const MATCH_RNG_SEED_BYTES = 16;

/**
 * A fresh secret for one match, from the platform's cryptographic source.
 *
 * Every roll of a match's luck comes from this, so it is made by the host as
 * the match starts and kept with the match's setup, which nothing sends a
 * seat or a watcher. It is written as hexadecimal because each half is
 * 64 bits and a JavaScript number holds 53.
 */
export function newMatchRngSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(MATCH_RNG_SEED_BYTES));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The setup with its seed taken out, for anything that leaves the server.
 *
 * Playback reads the luck recorded with each action and never the seed, so
 * an archive has no use for it, and leaving it out means a stored file never
 * says anything about how the match's rolls were made.
 */
export function unseededMatchSetup(setup: MatchSetup): UnseededMatchSetup {
  const { rngSeed: _secret, ...rest } = setup;
  return rest;
}
