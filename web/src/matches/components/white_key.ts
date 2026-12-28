/** The one white key: the next thing to press, by what it does. */
export type WhiteKey = "usePower" | "fire" | "watchReplay" | "nextUnit" | "nextBase";

/**
 * Which white key shows: what was just chosen comes first, then the units yet
 * to act, then the bases yet to build. Null leaves End turn to light alone.
 */
export function whiteKey(turn: {
  isPowerChosen: boolean;
  isAiming: boolean;
  isOver: boolean;
  idleUnits: number;
  freeSites: number;
}): WhiteKey | null {
  if (turn.isPowerChosen) return "usePower";
  if (turn.isAiming) return "fire";
  if (turn.isOver) return "watchReplay";
  if (turn.idleUnits > 0) return "nextUnit";
  return turn.freeSites > 0 ? "nextBase" : null;
}
