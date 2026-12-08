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
   * How far back an open lobby counts. Nothing closes a lobby nobody joins,
   * so without this a host whose lobbies went unanswered could never open
   * another.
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

/** What a player is told when a save would pass a map quota. */
export const MAP_QUOTA_REASONS: Record<MapQuotaLimit, string> = {
  maps: `An account may keep ${MAP_QUOTA.maps} maps, and you have that many. Save this as a new revision of one of them instead.`,
  newMapsPerDay: `You have started ${MAP_QUOTA.newMapsPerDay} new maps in the last day, the most an account may. Try again tomorrow.`,
  revisionsPerDay: `You have saved ${MAP_QUOTA.revisionsPerDay} boards in the last day, the most an account may. Try again tomorrow.`,
};

/** What a host is told when they hold as many open lobbies as they may. */
export const LOBBY_QUOTA_REFUSAL = `you already have ${LOBBY_QUOTA.open} lobbies waiting for players; open another once one of them starts, or a week after you opened it`;
