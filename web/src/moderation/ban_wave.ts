/**
 * What a ban takes down with it, when the moderator ticks the box: the
 * player's open lobbies and the maps still in the catalog, one act at a time.
 *
 * Each act can fail on its own. The server says when a lobby had already
 * closed or a map was already hidden, and only then does the tally say so.
 * Any other failure leaves the item up, and the tally counts it as left.
 */

import { isAlreadyDone } from "#/moderation/moderation_failure.ts";

export interface WaveTally {
  closed: number;
  /** Lobbies the server said were no longer open. */
  alreadyClosed: number;
  /** Lobbies that failed for any other reason, and may still be open. */
  lobbiesLeft: number;
  hidden: number;
  /** Maps the server said were already hidden. */
  alreadyHidden: number;
  /** Maps that failed for any other reason, and may still be up. */
  mapsLeft: number;
}

/** What a ban took down with it, for the banner that says so. */
export interface BanOutcome extends WaveTally {
  publicReason: string;
}

export const NO_WAVE: WaveTally = {
  closed: 0,
  alreadyClosed: 0,
  lobbiesLeft: 0,
  hidden: 0,
  alreadyHidden: 0,
  mapsLeft: 0,
};

/** Closes each lobby, then hides each map, in turn, and counts how each went. */
export async function runBanWave<Lobby, Map>({
  close,
  hide,
  lobbies,
  maps,
}: {
  close: (lobby: Lobby) => Promise<unknown>;
  hide: (map: Map) => Promise<unknown>;
  lobbies: readonly Lobby[];
  maps: readonly Map[];
}): Promise<WaveTally> {
  const tally = { ...NO_WAVE };
  for (const lobby of lobbies) {
    try {
      await close(lobby);
      tally.closed += 1;
    } catch (error) {
      if (isAlreadyDone(error)) tally.alreadyClosed += 1;
      else tally.lobbiesLeft += 1;
    }
  }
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
  const took = [
    tally.closed > 0 ? `closed ${count(tally.closed, "lobby", "lobbies")}` : null,
    tally.hidden > 0 ? `hid ${count(tally.hidden, "map", "maps")}` : null,
  ];
  const already = [
    tally.alreadyClosed > 0
      ? `${count(tally.alreadyClosed, "lobby", "lobbies")} had already closed or started`
      : null,
    tally.alreadyHidden > 0
      ? `${count(tally.alreadyHidden, "map was", "maps were")} already hidden`
      : null,
  ];
  const left = [
    tally.lobbiesLeft > 0
      ? `${count(tally.lobbiesLeft, "lobby", "lobbies")} couldn't be closed`
      : null,
    tally.mapsLeft > 0 ? `${count(tally.mapsLeft, "map", "maps")} couldn't be hidden` : null,
  ];
  const leftCount = tally.lobbiesLeft + tally.mapsLeft;
  return [
    sentence(took),
    sentence(already),
    sentence(left),
    leftCount > 0
      ? `${leftCount === 1 ? "It's" : "They're"} still listed below, to take down one by one.`
      : null,
  ].filter((part) => part !== null);
}

/** Whether anything the moderator asked to take down may still be up. */
export function hasLeftovers(tally: WaveTally): boolean {
  return tally.lobbiesLeft + tally.mapsLeft > 0;
}

function sentence(parts: readonly (string | null)[]): string | null {
  const said = parts.filter((part) => part !== null).join(" and ");
  return said === "" ? null : `${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
}

export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
