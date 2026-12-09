/**
 * What a ban takes down with it, when the moderator ticks the box: the
 * player's maps still in the catalog, one act at a time. Their open lobbies
 * need no box, since the ban itself closes them.
 *
 * Each act can fail on its own. The server says when a map was already
 * hidden, and only then does the tally say so. Any other failure leaves the
 * map up, and the tally counts it as left.
 */

import { isAlreadyDone } from "#/moderation/moderation_failure.ts";

export interface WaveTally {
  hidden: number;
  /** Maps the server said were already hidden. */
  alreadyHidden: number;
  /** Maps that failed for any other reason, and may still be up. */
  mapsLeft: number;
}

/** What a ban took down with it, for the banner that says so. */
export interface BanOutcome extends WaveTally {
  publicReason: string;
  /** How many open lobbies the player had, which the ban closes. */
  openLobbies: number;
}

export const NO_WAVE: WaveTally = {
  hidden: 0,
  alreadyHidden: 0,
  mapsLeft: 0,
};

/** Hides each map in turn, and counts how each went. */
export async function runBanWave<Map>({
  hide,
  maps,
}: {
  hide: (map: Map) => Promise<unknown>;
  maps: readonly Map[];
}): Promise<WaveTally> {
  const tally = { ...NO_WAVE };
  for (const map of maps) {
    try {
      await hide(map);
      tally.hidden += 1;
    } catch (error) {
      if (isAlreadyDone(error)) tally.alreadyHidden += 1;
      else tally.mapsLeft += 1;
    }
  }
  return tally;
}

/**
 * The tally in sentences: what was taken down, what was already down, and
 * what couldn't be, which is still listed on the panel.
 */
export function describeWave(tally: WaveTally): string[] {
  return [
    tally.hidden > 0 ? `Hid ${count(tally.hidden, "map", "maps")}.` : null,
    tally.alreadyHidden > 0
      ? `${count(tally.alreadyHidden, "map was", "maps were")} already hidden.`
      : null,
    tally.mapsLeft > 0 ? `${count(tally.mapsLeft, "map", "maps")} couldn't be hidden.` : null,
    tally.mapsLeft > 0
      ? `${tally.mapsLeft === 1 ? "It's" : "They're"} still listed below, to hide one by one.`
      : null,
  ].filter((part) => part !== null);
}

/** Whether anything the moderator asked to take down may still be up. */
export function hasLeftovers(tally: WaveTally): boolean {
  return tally.mapsLeft > 0;
}

export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
