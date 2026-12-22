/**
 * How much lasting content one account may put on the site.
 *
 * The rate limiters bound how fast an account writes, not how much it keeps:
 * two map saves a minute is close to three thousand maps a day, every one of
 * them three objects in the bucket and an entry in the public catalog. These
 * bound the total. Each is counted inside the write it guards, so two saves
 * or two lobbies sent at once cannot both slip under one.
 *
 * Every number is far above what a player drawing maps or hosting games
 * reaches, and low enough that a single account cannot fill the catalog or
 * the lobby list.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const MAP_QUOTA = {
  /** Maps one account may author, forks included. A revision is not a map. */
  maps: 100,
  /** New maps one account may start in a day. */
  newMapsPerDay: 10,
  /**
   * Boards one account may write in a day, a new map's first included. Each
   * is a document and two pictures in the bucket. A save that returns a map
   * to a board it already held writes nothing and is not counted.
   */
  revisionsPerDay: 30,
  /** The day the two daily counts look back over. */
  windowMs: DAY_MS,
} as const;

export const LOBBY_QUOTA = {
  /** Lobbies one account may host that are still waiting for players. */
  open: 10,
  /**
   * How far back an open lobby counts, and how long the public list shows
   * one. A lobby closes when its last player leaves or its host closes it,
   * but nothing closes one whose host just stops coming back, and without
   * this the list would keep every one of those.
   */
  windowMs: 7 * DAY_MS,
} as const;

/** Which of the map quotas a save would pass. */
export type MapQuotaLimit = "maps" | "newMapsPerDay" | "revisionsPerDay";

/** What the account has written, as the map quotas count it. */
export interface MapQuotaUsage {
  maps: number;
  newMapsToday: number;
  revisionsToday: number;
  /** When the oldest new map the daily count holds was started, or null. */
  oldestNewMapToday: Date | null;
  /** When the oldest board the daily count holds was written, or null. */
  oldestRevisionToday: Date | null;
}

/**
 * The quota a save would pass, or null when it fits.
 *
 * A new map spends from all three; another revision of a map only from the
 * daily count of boards.
 */
export function mapQuotaLimit(usage: MapQuotaUsage, isNewMap: boolean): MapQuotaLimit | null {
  if (isNewMap && usage.maps >= MAP_QUOTA.maps) return "maps";
  if (isNewMap && usage.newMapsToday >= MAP_QUOTA.newMapsPerDay) return "newMapsPerDay";
  if (usage.revisionsToday >= MAP_QUOTA.revisionsPerDay) return "revisionsPerDay";
  return null;
}

/**
 * What a player is told when a save would pass a map quota.
 *
 * The daily counts roll: a place comes back when the oldest write they hold
 * turns a day old, so the reason says how long that is rather than "tomorrow".
 * Nothing deletes a map yet, so the total is a lifetime one, and the way on
 * from it is a revision of a map the player already has.
 */
export function mapQuotaReason(limit: MapQuotaLimit, usage: MapQuotaUsage, now: Date): string {
  switch (limit) {
    case "maps":
      return `An account may keep ${MAP_QUOTA.maps} maps, and you have that many. Open one of your maps and revise it instead.`;
    case "newMapsPerDay":
      return `You have started ${MAP_QUOTA.newMapsPerDay} new maps in the last day, the most an account may. You can start another ${roomIn(usage.oldestNewMapToday, now)}.`;
    case "revisionsPerDay":
      return `You have saved ${MAP_QUOTA.revisionsPerDay} boards in the last day, the most an account may. You can save again ${roomIn(usage.oldestRevisionToday, now)}.`;
  }
}

/** How long until a write made at `oldest` leaves the daily window, in words. */
export function roomIn(oldest: Date | null, now: Date): string {
  if (oldest === null) return "shortly";
  const remaining = oldest.getTime() + MAP_QUOTA.windowMs - now.getTime();
  const minutes = Math.max(1, Math.ceil(remaining / 60_000));
  if (minutes < 60) return minutes === 1 ? "in a minute" : `in ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "in about an hour" : `in about ${hours} hours`;
}

/** What a host is told when they hold as many open lobbies as they may. */
export const LOBBY_QUOTA_REFUSAL = `you already have ${LOBBY_QUOTA.open} lobbies waiting for players; close one, or open another once one of them starts or turns a week old`;
