/*
 * What a viewer is told about a match they can read.
 *
 * One rule lives here, and it is the reason the module is separate from the
 * database code that calls it: a pending ranked pairing shows the match and
 * not the person.
 *
 * The confirmation window is the one moment in ranked play a player can walk
 * away from at no cost. If the other player's name were readable in that
 * window, a player could decline the opponents they do not want and accept the
 * rest, which is a real risk while the pool is small enough that everybody
 * knows everybody. So the seat, the creator fields, and the commander are all
 * withheld until both players are ready and the match can no longer be
 * refused. The fields are replaced here rather than hidden in the interface,
 * because a name that ships inside the payload is not hidden.
 *
 * A lobby seals the commanders the same way. A player sees that the other
 * seats have chosen, but not whom, until the match starts. A player who could
 * read the other pick could wait for it and answer with the CO that beats it.
 */

import type { Actor } from "#/auth/actor.ts";
import { matchViewAnyGrant } from "./match_authz.ts";
import type { MatchParticipantSnapshot, MatchSnapshot } from "./schemas.ts";

export const HIDDEN_OPPONENT_NAME = "Opponent";

/** A stand-in identity, so that no real user id travels with a pairing. */
export function hiddenOpponentUserId(slotIndex: number): string {
  return `hidden:${slotIndex}`;
}

/**
 * Whether this snapshot still withholds the other player.
 *
 * Only a ranked pairing reaches the pending phase, and it leaves that phase
 * the moment both players are ready.
 */
export function hidesOpponent(snapshot: MatchSnapshot): boolean {
  return (
    snapshot.phase === "pending" && !snapshot.participants.every((participant) => participant.ready)
  );
}

/**
 * Whether anyone may read this match. A ranked match is stored private only so
 * no one can join it; once both players have confirmed, anyone may watch it, as
 * its players' profiles list it. A canceled pairing was never confirmed, and
 * its seats show who declined.
 */
export function isOpenToWatch(snapshot: Pick<MatchSnapshot, "isPrivate" | "phase" | "pool">) {
  return (
    !snapshot.isPrivate ||
    (snapshot.pool !== null && snapshot.phase !== "pending" && snapshot.phase !== "cancelled")
  );
}

/** What decides who may read a match, which is less than a whole snapshot. */
export type MatchReadAccess = Pick<
  MatchSnapshot,
  "isPrivate" | "phase" | "pool" | "creatorUserId" | "joinSlug"
> & {
  participants: readonly Pick<MatchParticipantSnapshot, "userId">[];
};

/**
 * Whether a viewer may read a match: its page, and its board as a watcher.
 *
 * A private match stays unreadable to somebody who takes no part in it unless
 * they hold its join slug, which the invite link carries.
 */
export function canViewMatch(
  match: MatchReadAccess,
  viewerUserId: string | null,
  joinSlug: string | null,
  viewer: Actor | null,
): boolean {
  if (isOpenToWatch(match)) {
    return true;
  }
  // Taking part is checked below. This is the grant that reaches past it.
  if (matchViewAnyGrant(viewer) !== null) {
    return true;
  }
  if (viewerUserId !== null && match.creatorUserId === viewerUserId) {
    return true;
  }
  if (
    viewerUserId !== null &&
    match.participants.some((participant) => participant.userId === viewerUserId)
  ) {
    return true;
  }
  return match.joinSlug !== null && match.joinSlug === joinSlug;
}

/** Whether this snapshot withholds the commanders of the seats a viewer does not hold. */
export function sealsCommanders(snapshot: MatchSnapshot): boolean {
  return snapshot.phase === "draft" || snapshot.phase === "lobby";
}

function sealCommander(participant: MatchParticipantSnapshot): MatchParticipantSnapshot {
  if (participant.coId === null) return participant;
  return { ...participant, coId: null, isCoSealed: true };
}

export function applyViewerVisibility(
  snapshot: MatchSnapshot,
  viewerUserId: string | null,
): MatchSnapshot {
  const joinSlug = viewerUserId === snapshot.creatorUserId ? snapshot.joinSlug : null;
  if (sealsCommanders(snapshot)) {
    return {
      ...snapshot,
      joinSlug,
      participants: snapshot.participants.map((participant) =>
        participant.userId !== null && participant.userId === viewerUserId
          ? participant
          : sealCommander(participant),
      ),
    };
  }
  if (!hidesOpponent(snapshot)) return { ...snapshot, joinSlug };

  // The creator of a ranked match is one of its two players, so the creator
  // fields name the opponent as surely as the seat does.
  const hideCreator = snapshot.creatorUserId !== viewerUserId;
  return {
    ...snapshot,
    joinSlug,
    creatorUserId: hideCreator ? hiddenOpponentUserId(0) : snapshot.creatorUserId,
    creatorName: hideCreator ? HIDDEN_OPPONENT_NAME : snapshot.creatorName,
    participants: snapshot.participants.map((participant) =>
      participant.userId === viewerUserId
        ? participant
        : {
            ...participant,
            userId: hiddenOpponentUserId(participant.slotIndex),
            userName: HIDDEN_OPPONENT_NAME,
            coId: null,
          },
    ),
  };
}

/** What a closed lobby is called, to anyone who is not staff. */
export const CLOSED_LOBBY_NAME = "Closed lobby";

/**
 * A closed lobby's name, kept from everyone but staff.
 *
 * A moderator closes a lobby so that its name leaves public pages, and the
 * match stays readable at its address after that. So once a lobby that never
 * started is canceled, its name is replaced for anyone who cannot see every
 * match. A ranked pairing is canceled for running out of time, not for its
 * name, and its name is the pool's anyway, so it is left as it is. A lobby its
 * players closed reads the same as one a moderator did, so nobody can tell
 * which it was.
 */
export function maskClosedLobby(snapshot: MatchSnapshot, actor: Actor | null): MatchSnapshot {
  if (!isClosedLobby(snapshot)) return snapshot;
  if (matchViewAnyGrant(actor) !== null) return snapshot;
  return { ...snapshot, name: CLOSED_LOBBY_NAME };
}

/**
 * `maskClosedLobby` for a caller that has not read the actor, which reads
 * it only for a closed lobby, the one snapshot it decides anything about.
 */
export async function maskClosedLobbyFor(
  snapshot: MatchSnapshot,
  readActor: () => Promise<Actor | null>,
): Promise<MatchSnapshot> {
  if (!isClosedLobby(snapshot)) return snapshot;
  return maskClosedLobby(snapshot, await readActor());
}

function isClosedLobby(snapshot: MatchSnapshot): boolean {
  return snapshot.phase === "cancelled" && snapshot.pool === null;
}
