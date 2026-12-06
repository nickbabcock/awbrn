import type { GameRunner, MatchBoardKey } from "#/engine/game_runner.ts";
import type { Observation, ObservedTransition } from "#/wasm/awbrn_server.js";
import type {
  InitialBoardMessage,
  MatchWebSocketMessage,
  ReviewBoundary,
  ReviewFailedMessage,
} from "./match_protocol";

/** What giving a board back to play asks of the engine. */
export interface BoardHandBack {
  exitBoardReview(board: MatchBoardKey): Promise<void>;
  applyLiveTransition(board: MatchBoardKey, transition: ObservedTransition): Promise<void>;
}

/**
 * Give a board that was being read back to play, with the newest live board
 * on it.
 *
 * The engine drops what it held at the edge as it leaves the reading, so the
 * live board goes on after. It is read once the engine has left, not when it
 * was asked to: a live action that landed during the trip has gone on the
 * board already, and an older board put on after it would undo it, with
 * nothing to correct it until a reconnect. Putting the newest board on again
 * after the action that brought it changes nothing.
 */
export async function handBoardBack(
  engine: BoardHandBack,
  board: MatchBoardKey,
  latestLive: () => Observation | null,
): Promise<void> {
  await engine.exitBoardReview(board);
  const live = latestLive();
  if (live === null) throw new Error("no live board to put back");
  await engine.applyLiveTransition(board, { post: live, events: [] });
}

/**
 * A connection's board has come, and loads once React has drawn it. The
 * moves sent after it come at once, so a live board has them wait for it
 * rather than go on the board it replaces, which it would then undo: after a
 * reconnect, a clock that ran out while the page was away follows its board
 * at once. A map alone, for somebody watching in fog, takes no moves.
 */
export function boardArrived(
  runner: Pick<GameRunner, "expectBaseline">,
  board: MatchBoardKey,
  message: InitialBoardMessage,
): void {
  if (message.gameState) runner.expectBaseline(board);
}

/**
 * Whether `message` can leave the match past the outline last read, so the
 * outline is asked for again: a move made live, or a board sent again, as on
 * a reconnect or a hotseat handoff, whose turn just closed.
 */
export function movesOutline(message: MatchWebSocketMessage): boolean {
  switch (message.type) {
    case "initialBoard":
    case "playerUpdate":
      return true;
    case "spectatorState":
      return true;
    default:
      return false;
  }
}

/**
 * The seat a live message puts on the move, or undefined where it says
 * nothing of it. A seat hears the turn pass in its own update, and somebody
 * watching an open match in the spectator state that carries the same
 * action, so both see the heading, the clocks and the turn change at once.
 * One watching in fog hears neither, only that there is fog, and stays on
 * the turn the board opened on.
 */
export function liveActiveSlot(message: MatchWebSocketMessage): number | null | undefined {
  switch (message.type) {
    case "initialBoard":
      return message.gameState?.activePlayerSlot ?? null;
    case "playerUpdate":
      return message.activePlayerSlot;
    case "spectatorState":
      return message.activePlayerSlot;
    default:
      return undefined;
  }
}

/** What the page says of a match that will not be read back. */
export const REVIEW_REFUSED_WORDS = "This match cannot be read back.";
/** What the page says of a moment it could not show. */
export const REVIEW_FAILED_WORDS = "That moment of the match could not be shown.";

/** Where a reading stood as a question about the past came back unanswered. */
export interface ReviewFailedState {
  /** Whether the board is out of play, being read. */
  isReviewing: boolean;
  /** Whether a step waits on the outline before it can go out. */
  hasHeldStep: boolean;
  /** Whether the reading was on its way back to the live board. */
  wasReturning: boolean;
  /** Whether the reading has put a moment on the board yet. */
  isReviewShown: boolean;
  /**
   * Whether an answer to another question is still on its way, with this
   * one counted as answered.
   */
  isAnswerComing: boolean;
}

/** What the page does about a question of the past that went unanswered. */
export interface ReviewFailedPlan {
  /** Let go of the step that waited on the outline. */
  dropHeldStep: boolean;
  /** Give the keys back, as nothing more is coming. */
  releaseKeys: boolean;
  /**
   * End the reading and give the board back to play: a reading that could
   * not leave, or never showed a moment, would otherwise hold the board out
   * of play with nothing on its way to it.
   */
  putBack: boolean;
  /** What to tell the viewer. */
  words: string;
}

/**
 * Decide what an unanswered question about the past does to the page, or
 * null where it does nothing.
 *
 * The outline the page asks for on its own is a convenience: a match that
 * cannot be read back says so only when somebody reaches back, with a step
 * held for the outline. A seek is always the viewer's own. Whatever it was,
 * every order stands, and the seat can always play: the board goes back to
 * the match as the page was last shown it when nothing else would bring it.
 */
export function afterReviewFailed(
  message: Pick<ReviewFailedMessage, "request" | "reason">,
  state: ReviewFailedState,
): ReviewFailedPlan | null {
  const isOutline = message.request === "reviewOutline";
  if (isOutline && (!state.isReviewing || !state.hasHeldStep)) return null;
  const releaseKeys = !state.isAnswerComing;
  return {
    dropHeldStep: isOutline,
    releaseKeys,
    putBack: releaseKeys && (state.wasReturning || !state.isReviewShown),
    words: message.reason === "refused" ? REVIEW_REFUSED_WORDS : REVIEW_FAILED_WORDS,
  };
}

/**
 * Reading a match's outline.
 *
 * The outline is one entry for each boundary the match can be read at, the
 * opening included, so entry `k` describes the match after `k` actions. It
 * carries no board: what it is for is naming a moment and finding where the
 * turns beside it begin, which is what turn-by-turn stepping is spelled
 * against.
 *
 * A turn is a day and the seat holding it. Both come from the engine, which
 * decided them by the rules; nothing here works out whose turn it is.
 */

function turnAt(boundaries: readonly ReviewBoundary[], index: number): string | null {
  const boundary = boundaries[index];
  if (boundary === undefined || boundary.activeSlot === null) return null;
  return `${boundary.day}:${boundary.activeSlot}`;
}

/** Where the turn holding this boundary began. */
export function turnStart(boundaries: readonly ReviewBoundary[], index: number): number {
  const turn = turnAt(boundaries, index);
  if (turn === null) return index;

  let start = index;
  while (start > 0 && turnAt(boundaries, start - 1) === turn) {
    start -= 1;
  }
  return start;
}

/** Where the turn after this boundary's turn begins, or null in the last one. */
export function nextTurnStart(boundaries: readonly ReviewBoundary[], index: number): number | null {
  const turn = turnAt(boundaries, index);
  if (turn === null) return null;

  for (let candidate = index + 1; candidate < boundaries.length; candidate += 1) {
    const next = turnAt(boundaries, candidate);
    // A boundary past the end of the match holds no turn, so it is not one to
    // step on to: what is after the last turn is nothing.
    if (next === null) return null;
    if (next !== turn) return candidate;
  }
  return null;
}

/**
 * Where the turn before this boundary's turn began, or null in the first one.
 *
 * A viewer part-way through a turn is taken to the start of the turn they are
 * reading first, which is the step back they meant.
 */
export function previousTurnStart(
  boundaries: readonly ReviewBoundary[],
  index: number,
): number | null {
  const start = turnStart(boundaries, index);
  if (start < index) return start;
  return start > 0 ? turnStart(boundaries, start - 1) : null;
}

/**
 * Where a step of one size in one direction lands, or null for a step there is
 * nowhere to take.
 *
 * An action step is a count and a turn step is a search, but a caller asking
 * for either is asking the same question — where does this key put me — so
 * both are answered here rather than at each key.
 */
export function stepTarget(
  boundaries: readonly ReviewBoundary[],
  from: number,
  kind: "action" | "turn",
  delta: number,
): number | null {
  const target =
    kind === "action"
      ? Math.min(Math.max(from + delta, 0), boundaries.length - 1)
      : delta < 0
        ? previousTurnStart(boundaries, from)
        : nextTurnStart(boundaries, from);
  return target === null || target === from ? null : target;
}
