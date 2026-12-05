import type { GameRunner } from "#/engine/game_runner.ts";

/**
 * A press of the play key, which asks for the opposite of what the key
 * showed when it was pressed: Pause pauses and Play plays.
 *
 * The board can stop a play before the page hears of it: a step, a turn or
 * a jump stops it, and the key still shows Pause for a few frames after. A
 * press read as a toggle of the board would start the stopped play again,
 * and the viewer's Pause would look ignored. Space, pressed on the board
 * itself, toggles what the board holds.
 */
export function pressPlayKey(
  runner: Pick<GameRunner, "replaySetPlaying">,
  shownPlaying: boolean,
): Promise<void> {
  return runner.replaySetPlaying(!shownPlaying);
}
