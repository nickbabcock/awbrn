import type { MatchSnapshot } from "./schemas.ts";

/**
 * What a lobby is waiting on, in one line, for a player seated in it: who has
 * yet to come, then who has yet to ready.
 */
export function lobbyStatus(
  match: Pick<MatchSnapshot, "maxPlayers" | "participants">,
  viewerUserId: string,
): string {
  const openCount = match.maxPlayers - match.participants.length;
  if (openCount > 0) {
    if (match.maxPlayers === 2) return "Waiting for an opponent";
    return `Waiting for ${openCount} more ${openCount === 1 ? "player" : "players"}`;
  }

  // By person: a hotseat player is ready once every seat they hold is.
  const people = new Map<string, { name: string; isReady: boolean; joinedAt: number }>();
  for (const seat of match.participants) {
    if (seat.userId === null) continue;
    const isReady = seat.ready && (people.get(seat.userId)?.isReady ?? true);
    people.set(seat.userId, {
      name: seat.userName,
      isReady,
      joinedAt: Date.parse(seat.joinedAt),
    });
  }
  const viewer = people.get(viewerUserId);
  people.delete(viewerUserId);
  const others = [...people.values()];
  const waitingOn = others.filter((person) => !person.isReady);

  // Ready is the key beside this line, so it says what the others have done.
  if (viewer && !viewer.isReady) {
    const [other] = others;
    if (!other || (others.length > 1 && waitingOn.length === 0)) return "Ready when you are";
    if (others.length > 1) return "Every seat is taken";
    if (other.isReady) return `${other.name} is ready`;
    return other.joinedAt > viewer.joinedAt ? `${other.name} joined` : "Waiting for you both";
  }
  if (waitingOn.length === 0) return "Everyone is ready";
  return waitingOn.length === 1
    ? `Waiting for ${waitingOn[0]!.name}`
    : `Waiting for ${waitingOn.length} players`;
}

/**
 * The path that brings someone to an open seat. Null with none open, and for a
 * private lobby's guest, who is not told its invite.
 */
export function invitePath({
  isPrivate,
  joinSlug,
  matchId,
  maxPlayers,
  participants,
}: Pick<MatchSnapshot, "isPrivate" | "joinSlug" | "matchId" | "maxPlayers" | "participants">):
  | string
  | null {
  if (participants.length >= maxPlayers || (isPrivate && !joinSlug)) return null;
  return `/matches/${matchId}${isPrivate ? `?join=${joinSlug}` : ""}`;
}
