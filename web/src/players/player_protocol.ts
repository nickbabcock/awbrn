/**
 * What a player's durable object says to that player's open tabs.
 *
 * The match durable object is the authority on whose turn it is; these are
 * announcements that it has changed, not the state itself. A tab that hears
 * one re-reads the counts it shows, which is why nothing here carries a count.
 */

import type { RankedPool } from "#/matches/schemas.ts";

/** A turn has opened for this player. Worth interrupting them for. */
export interface TurnStartedNotification {
  type: "turnStarted";
  matchId: string;
  matchName: string;
  /** When the turn runs out, in milliseconds, or null with no clock. */
  deadlineAt: number | null;
}

/** A turn of this player's has closed. Worth a quieter refresh. */
export interface TurnEndedNotification {
  type: "turnEnded";
  matchId: string;
}

/**
 * A rated match has moved this player's rating.
 *
 * The rating is applied after the match ends, by the durable object which owns
 * the pool, so the report of a match a player is reading can be open before
 * the number moves. This lets that page fill the number in rather than ask
 * again for it. It carries no push: a rating is not worth waking a phone for.
 */
export interface RatingChangedNotification {
  type: "ratingChanged";
  matchId: string;
  pool: RankedPool;
  ratingBefore: number;
  ratingAfter: number;
}

export type PlayerNotification =
  | TurnStartedNotification
  | TurnEndedNotification
  | RatingChangedNotification;

/** The opening frame, so a tab knows the socket is live and not merely open. */
export interface PlayerReadyMessage {
  type: "ready";
}

export type PlayerSocketMessage = PlayerNotification | PlayerReadyMessage;

/**
 * A tab reporting whether the player can see it.
 *
 * A hidden tab is an open socket the player is not reading, so it is told what
 * changed and the player is still sent a notification. Without this a player
 * with a forgotten tab would never hear anything.
 */
export interface PlayerVisibilityMessage {
  type: "visibility";
  visible: boolean;
}

export type PlayerClientMessage = PlayerVisibilityMessage;

/**
 * What the service worker receives and draws a notification from.
 *
 * The wording is settled here rather than in the service worker, which has no
 * build step of its own and would otherwise be a second place these sentences
 * are written. It draws what it is given.
 */
export interface PushDigestPayload {
  type: "turnDigest";
  /** The line the notification leads with. */
  title: string;
  /** What it says underneath. */
  body: string;
  /** Where clicking it takes the player. */
  url: string;
  /** How many matches are waiting, which can exceed the ones named. */
  total: number;
}

/** How many matches a single notification names before it only counts them. */
export const PUSH_DIGEST_LIMIT = 3;

/**
 * The close code of a player's socket closed because they opened too many
 * others: the same one a match closes such a socket with. A tab out of view
 * does not reconnect after it until it is looked at again, or two hidden tabs
 * would take turns closing each other.
 */
export const PLAYER_SOCKET_SUPERSEDED = 4008;

export function parsePlayerClientMessage(raw: unknown): PlayerClientMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const message = raw as Partial<PlayerVisibilityMessage>;
  if (message.type === "visibility" && typeof message.visible === "boolean") {
    return { type: "visibility", visible: message.visible };
  }
  return null;
}

/**
 * The most of a match's name a notification shows, in characters as a reader
 * counts them.
 *
 * A name is whatever the match's host typed, and the whole message has to fit
 * in the one encrypted record a push service accepts (about 4 KB). Clamping
 * each name is what makes that hold for any names at all: three of these,
 * even with every character escaped six bytes wide in JSON, stay far inside it.
 */
export const PUSH_DIGEST_NAME_MAX = 60;

/**
 * How much of a name is looked at, in UTF-16 units: room for one more code
 * point than the limit. Everything kept comes from here, which is what bounds
 * the clamped name whatever the name is made of.
 */
const DIGEST_NAME_HEAD_UNITS = (PUSH_DIGEST_NAME_MAX + 1) * 2;

let graphemes: Intl.Segmenter | undefined;

/** The characters of a string as a reader counts them, or its code points without ICU. */
function splitCharacters(value: string): string[] {
  if (typeof Intl.Segmenter !== "function") {
    return Array.from(value);
  }
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(graphemes.segment(value), (part) => part.segment);
}

function clampDigestName(name: string): string {
  // Characters as a reader sees them, so a cut never splits a surrogate pair,
  // a flag, a joined emoji, or a letter from its accent.
  const head = name.slice(0, DIGEST_NAME_HEAD_UNITS);
  const characters = splitCharacters(head);
  const isWhole = head.length === name.length;
  if (isWhole && characters.length <= PUSH_DIGEST_NAME_MAX) {
    return name;
  }
  // The head's last character may have been cut by the slice, so it is only
  // kept when the slice took the whole name.
  const kept = Math.min(PUSH_DIGEST_NAME_MAX - 1, characters.length - (isWhole ? 0 : 1));
  return `${characters.slice(0, kept).join("").trimEnd()}…`;
}

/** One match a player has been left to play. */
export interface WaitingMatch {
  matchId: string;
  matchName: string;
}

/**
 * Write the notification for the matches waiting on a player.
 *
 * A player with one waiting match is sent to it, and one with several is sent
 * to the list, because a notification that names three matches cannot open
 * three of them.
 */
export function buildTurnDigest(waiting: WaitingMatch[]): PushDigestPayload {
  const named = waiting.slice(0, PUSH_DIGEST_LIMIT);
  const names = named.map((match) => clampDigestName(match.matchName));
  const remaining = waiting.length - named.length;

  return {
    type: "turnDigest",
    title: waiting.length === 1 ? "Your move" : `Your move in ${waiting.length} matches`,
    body: remaining > 0 ? `${names.join(", ")} and ${remaining} more` : names.join(", "),
    url:
      waiting.length === 1 && waiting[0] !== undefined
        ? `/matches/${waiting[0].matchId}`
        : "/my/matches",
    total: waiting.length,
  };
}
