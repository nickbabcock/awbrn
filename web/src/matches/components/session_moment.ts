/** A live match's side of the moment announcer, and what its session says of a reading. */
import { REVIEW_OPENING, reviewSayingWords } from "#/matches/components/board_announcements.ts";
import {
  momentWords,
  type MomentPosition,
  type MomentVoice,
  type ReplayAt,
} from "#/matches/components/moment_announcer.ts";
import type { LogBoundary } from "#/matches/components/turn_log.ts";
import { callNameOf, type CalledArmy } from "#/matches/match_armies.ts";
import {
  reviewTotal,
  sessionTurnLog,
  viewerType,
  type MatchSessionState,
  type ReviewSaying,
} from "#/matches/match_session_machine.ts";
import type { momentSlice } from "#/matches/match_session_slices.ts";

/** Moment `index` of a live match's log. */
function momentAt(
  log: readonly LogBoundary[],
  outline: MatchSessionState["outline"],
  index: number,
): ReplayAt {
  return { index, day: log[index]?.day ?? 1, activePlayerId: outline?.[index]?.activeSlot ?? null };
}

/** Where a live match's reading stands: at live it follows the newest moment quietly. */
export function sessionMoment({
  log,
  outline,
  at,
  total,
  isLive,
}: ReturnType<typeof momentSlice>): {
  position: MomentPosition | null;
  isQuiet: boolean;
} {
  const index = isLive ? (log?.length ?? 0) - 1 : at;
  return {
    position:
      log === null || index === null || index < 0
        ? null
        : { ...momentAt(log, outline, index), total: total ?? log.length - 1 },
    isQuiet: isLive,
  };
}

/** How a live match's moments are said, by its armies' names, to `viewerSlot`'s seat. */
export function sessionVoice(
  log: readonly LogBoundary[] | null,
  armies: readonly CalledArmy[],
  viewerSlot: number | null,
  viewer: MomentVoice["viewer"],
): MomentVoice {
  const nameOf = (playerId: number | null) => callNameOf(armies, playerId);
  return { outline: log, nameOf, viewerSlot, viewer, opening: REVIEW_OPENING };
}

/**
 * The words for what the session says of a reading (`sayReview`). A landing
 * says the action it played, as a step onto it says it, then the way back,
 * as one sentence. `ownSlot` is the viewer's seat, or null where no turn is
 * theirs alone.
 */
export function reviewSaying(
  saying: ReviewSaying,
  state: MatchSessionState,
  armies: readonly CalledArmy[],
  ownSlot: number | null,
  isPositionSaid: boolean,
): string | null {
  const log = sessionTurnLog(state);
  const index = saying.kind === "landed" ? saying.index : 0;
  const action =
    log === null || index < 1 || index >= log.length
      ? null
      : momentWords(
          momentAt(log, state.outline, index - 1),
          { ...momentAt(log, state.outline, index), total: reviewTotal(state) ?? log.length - 1 },
          sessionVoice(log, armies, ownSlot, viewerType(state)),
          isPositionSaid,
        );
  return reviewSayingWords(saying, ownSlot, (slot) => callNameOf(armies, slot), action);
}
