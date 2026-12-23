import type { MatchParticipantSnapshot } from "#/matches/schemas.ts";

type Seat = Pick<MatchParticipantSnapshot, "outcome" | "slotIndex">;

/**
 * Who the viewer faces: their own seat, on the move when they hold several,
 * and the enemy whose turn it is or whose turn comes next. An army already out
 * of the match is no one to face; on one device, the next seat is.
 */
export function facing<T extends Seat>({
  activeSlot,
  ownSlots,
  seats,
  teams = [],
}: {
  activeSlot: number | null;
  ownSlots: readonly number[];
  seats: readonly T[];
  teams?: readonly number[];
}): { near: T | null; far: T | null; others: T[] } {
  const order = seats
    .filter((seat) => seat.outcome === null)
    .sort((left, right) => left.slotIndex - right.slotIndex);
  const own = order.filter((seat) => ownSlots.includes(seat.slotIndex));
  const near = own.find((seat) => seat.slotIndex === activeSlot) ?? own[0] ?? null;
  const after = near ? order.indexOf(near) + 1 : 0;
  const inTurn = [...order.slice(after), ...order.slice(0, after)].filter((seat) => seat !== near);
  const side = near ? teams[near.slotIndex] : undefined;
  const enemies = inTurn.filter(
    (seat) => !own.includes(seat) && (side === undefined || teams[seat.slotIndex] !== side),
  );
  const far =
    enemies.find((seat) => seat.slotIndex === activeSlot) ?? enemies[0] ?? inTurn[0] ?? null;
  return { near, far, others: inTurn.filter((seat) => seat !== far && !own.includes(seat)) };
}
