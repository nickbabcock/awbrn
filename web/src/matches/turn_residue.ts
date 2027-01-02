import type { TurnReadinessChanged } from "#/wasm/awbrn_wasm.js";

/**
 * What ending the turn now would leave behind, `null` when it would leave
 * nothing, or `undefined` when readiness is not known.
 *
 * A turn is ended many times a match, so a question asked every time is one
 * that gets clicked through. This asks only when there is something to say, and
 * says what it is: the prompt is the answer, not a speed bump in front of it.
 */
export function describeTurnResidue(
  readiness: TurnReadinessChanged | undefined,
  isPowerReady: boolean,
): string | null | undefined {
  if (readiness === undefined) {
    return undefined;
  }

  const left: string[] = [];
  const idleUnits = readiness.idle.length;
  const freeSites = readiness.freeSites;
  if (idleUnits > 0) left.push(idleUnits === 1 ? "1 unit" : `${idleUnits} units`);
  if (freeSites > 0) left.push(freeSites === 1 ? "1 base" : `${freeSites} bases`);
  // The power is named last, because it is the one of the three that is gone
  // rather than merely postponed: a turn ended on a full meter is a power the
  // opponent moves before.
  if (isPowerReady) left.push(left.length === 0 ? "Your CO power" : "your CO power");
  if (left.length === 0) {
    return null;
  }

  const listed =
    left.length === 1
      ? left[0]
      : `${left.slice(0, -1).join(", ")} and ${left[left.length - 1] ?? ""}`;
  return `${listed} unused`;
}

/**
 * What the board says is left of the turn that began with action
 * `turnBegan`, or undefined until it has drawn that action. The match moves
 * on as the host says so, and the board plays each move after: a readiness
 * from before is of the last turn, with nothing left in it, and End turn
 * would light over the opponent's moves.
 */
export function readinessOfTurn(
  readiness: TurnReadinessChanged | undefined,
  turnBegan: number | null,
): TurnReadinessChanged | undefined {
  const drawn = readiness?.action;
  return turnBegan === null || drawn === undefined || drawn < turnBegan ? undefined : readiness;
}

/**
 * The turn the page shows. The match moves on before the board draws it, and
 * all that shows whose turn it is follows the board, so that it changes at
 * once. Only whether an order may be given waits for both.
 */
export function readDrawnTurn({
  activeSlot,
  boardSlot,
  isBoardCaughtUp,
  viewerSlot,
}: {
  /** Whose turn the match is on. */
  activeSlot: number | null;
  /** Whose turn the board is drawing, or null with no board to follow. */
  boardSlot: number | null;
  /** Whether the board has drawn the action the match's turn began with. */
  isBoardCaughtUp: boolean;
  viewerSlot: number | null;
}): { slot: number | null; isViewers: boolean; isPlayable: boolean } {
  const slot = boardSlot ?? activeSlot;
  const isViewers = viewerSlot !== null && slot === viewerSlot;
  return {
    slot,
    isViewers,
    isPlayable: isViewers && activeSlot === viewerSlot && isBoardCaughtUp,
  };
}

/**
 * Why the end-turn question is open: something is left to do, the board's
 * chord asked, or the dock's guard held the press (tap_guard.ts).
 */
export type EndTurnAsk = "residue" | "chord" | "guarded";

/**
 * Whether an open end-turn question has been answered by the board: the
 * readiness is gone, the turn it was put in has passed (by the clock, or from
 * another tab), or it asked about what was left and nothing is. A question
 * kept open past its turn would end the next one. A watcher has no turn to
 * end, and the board's chord asks whoever presses it.
 */
export function isEndTurnAskSettled(question: {
  readiness: TurnReadinessChanged | undefined;
  residue: string | null | undefined;
  ask: EndTurnAsk | null;
  viewerSlot: number | null | undefined;
  activeSlot: number | null;
}): boolean {
  return (
    question.readiness === undefined ||
    typeof question.viewerSlot !== "number" ||
    question.viewerSlot !== question.activeSlot ||
    (question.residue === null && question.ask === "residue")
  );
}

/**
 * What a key does on the open end-turn question. The chord that asked answers
 * too, where the player means it: a second Ctrl+Enter confirms, and the first
 * held down, or one while the turn is already ending, is swallowed. It never
 * goes on to the key in focus, "Keep playing", which Enter would press.
 */
export function endTurnAnswer(
  event: { key: string; ctrlKey: boolean; repeat: boolean },
  isEnding: boolean,
): "ignore" | "swallow" | "confirm" {
  if (event.key !== "Enter" || !event.ctrlKey) return "ignore";
  return event.repeat || isEnding ? "swallow" : "confirm";
}
