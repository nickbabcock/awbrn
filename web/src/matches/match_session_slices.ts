import { shallow } from "zustand/vanilla/shallow";
import { fallDayFromOutline } from "./components/army_falls.ts";
import type { LogBoundary } from "./components/turn_log.ts";
import type { MatchArmy } from "./match_armies.ts";
import {
  boardFailure,
  currentIndex,
  isReading,
  isReviewBusy,
  isReviewOffline,
  reviewTotal,
  sessionTurnLog,
  type MatchSessionState,
} from "./match_session_machine.ts";

/**
 * The slices of the session the match page's parts read, with no React in
 * them. A part reads its slice through `useSession`, which takes the value a
 * selector returns as the part's snapshot: one that is a new object for an
 * unchanged state would render the part without end, and one that is a new
 * object for every state would render it with every action. So each slice
 * that builds an object is a {@link shallowSlice}.
 */

/**
 * A selector that hands back the object it returned last while the new one
 * is shallow-equal to it: the same snapshot for every state that does not
 * change what it reads.
 */
export function shallowSlice<T>(
  select: (state: MatchSessionState) => T,
): (state: MatchSessionState) => T {
  let last: { value: T } | null = null;
  return (state) => {
    const next = select(state);
    if (last !== null && shallow(last.value, next)) return last.value;
    last = { value: next };
    return next;
  };
}

/**
 * What the page itself shows of the session. The parts that change with each
 * action (the turn log, the review keys, the heading of a reading, the moment
 * announcer) read their own slices, and what only the session needs (the
 * live board, the seeks, the lines the host told) is left out, so a change
 * there renders nothing here.
 */
export const pageSlice = shallowSlice((state: MatchSessionState) => ({
  // A match that is over is on nobody's turn, and no clock runs, whatever its
  // last action left.
  activeSlot: state.results === null ? state.activeSlot : null,
  boardError: boardFailure(state),
  clock: state.results === null ? state.clock : null,
  falls: state.falls,
  initialBoard: state.initialBoard,
  isResultOpen: state.isResultOpen,
  matchError: state.matchError,
  hasOutline: state.outline !== null,
  pending: state.pending,
  results: state.results,
  review: state.review,
  reviewError: state.reviewError,
  socket: state.socket,
  spectatorFogActive: state.spectatorFogActive,
  turnBegan: state.turnBegan,
  viewerSlot: state.viewerSlot,
}));

/** What the review keys are drawn from. */
export const reviewKeysSlice = shallowSlice((state: MatchSessionState) => ({
  outline: state.outline,
  review: state.review,
  at: currentIndex(state),
  total: reviewTotal(state),
  isBusy: isReviewBusy(state),
  isOffline: isReviewOffline(state),
}));

/** What the moment announcer says a reading's place from. */
export const momentSlice = shallowSlice((state: MatchSessionState) => ({
  log: sessionTurnLog(state),
  outline: state.outline,
  at: currentIndex(state),
  total: reviewTotal(state),
  isLive: !isReading(state.review),
}));

/**
 * The log a reading heads the page with, and where it stands; null while
 * live, so an action landing on a live match changes nothing here.
 */
export const readingLog = shallowSlice(
  (
    state: MatchSessionState,
  ): { boundaries: readonly LogBoundary[]; currentIndex: number; total: number } | null => {
    if (!isReading(state.review)) return null;
    const boundaries = sessionTurnLog(state);
    const at = currentIndex(state);
    const total = reviewTotal(state);
    return boundaries === null || at === null || total === null
      ? null
      : { boundaries, currentIndex: at, total };
  },
);

/**
 * The day the outline gives each fallen army's fall, by seat: a primitive
 * for each, so the slice is shallow-equal from one action to the next. The
 * outline grows with every action, and the day it gives a fall does not.
 */
export function outlineFallDays(
  state: MatchSessionState,
  armies: readonly MatchArmy[],
  turnOrder: readonly number[],
): Record<number, number | null> {
  const days: Record<number, number | null> = {};
  const { outline } = state;
  if (outline === null) return days;
  for (const army of armies) {
    const slot = army.entry.playerId;
    if (army.entry.eliminated) days[slot] = fallDayFromOutline(outline, slot, turnOrder);
  }
  return days;
}
