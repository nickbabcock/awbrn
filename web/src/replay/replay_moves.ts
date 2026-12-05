import type { LatestSeekOptions } from "#/components/latest_seek.ts";
import type { GameRunner } from "#/engine/game_runner.ts";

/** A step through the archive by actions or by turns. */
export interface ReplayStep {
  by: "action" | "turn";
  delta: number;
}

/**
 * A move through the archive: where a dragged scrubber's thumb is, or a plan
 * of a jump to a place, or none, and the steps pressed after it, in order.
 */
export type ReplayMove =
  | number
  | { jump: ((runner: GameRunner) => Promise<void>) | null; steps: readonly ReplayStep[] };

/** A step by `delta` actions or turns, as a move. */
export function stepMove(by: ReplayStep["by"], delta: number): ReplayMove {
  return { jump: null, steps: [{ by, delta }] };
}

/** A jump to a place in the archive, as a move. */
export function jumpMove(jump: (runner: GameRunner) => Promise<void>): ReplayMove {
  return { jump, steps: [] };
}

/**
 * Presses that come faster than the board answers are counted, not dropped:
 * steps waiting behind a move are taken after it, in the order pressed, and
 * steps of one kind and one way side by side are one step by their sum. Steps
 * back and forth are not summed: a step back at the first action goes
 * nowhere, so back, back, forward from the first action ends one forward,
 * not where their sum says. A jump to a place replaces what waits, as the
 * place is where the newest press says.
 */
export const REPLAY_MOVES: LatestSeekOptions<ReplayMove> = {
  merge: (waiting, next) => {
    if (typeof next === "number" || next.jump !== null) return null;
    const plan =
      typeof waiting === "number"
        ? { jump: (runner: GameRunner) => runner.replayJump(waiting), steps: [] }
        : waiting;
    const steps = [...plan.steps];
    for (const step of next.steps) {
      const last = steps.at(-1);
      if (last?.by === step.by && Math.sign(last.delta) === Math.sign(step.delta))
        steps[steps.length - 1] = { by: step.by, delta: last.delta + step.delta };
      else steps.push(step);
    }
    return { jump: plan.jump, steps };
  },
};

/** Take a step through the archive. */
function stepBy(runner: GameRunner, step: ReplayStep) {
  if (step.delta === 0) return Promise.resolve();
  return step.by === "action" ? runner.replayStep(step.delta) : runner.replayStepTurn(step.delta);
}

/**
 * Make a planned move: its jump, then its steps one after another. `onLeft`
 * hears what is left of it as each part is made, so a failed part is where
 * a retry starts.
 */
export async function runMove(
  runner: GameRunner,
  move: Exclude<ReplayMove, number>,
  onLeft: (rest: ReplayMove) => void,
): Promise<void> {
  if (move.jump !== null) await move.jump(runner);
  for (const [index, step] of move.steps.entries()) {
    onLeft({ jump: null, steps: move.steps.slice(index) });
    await stepBy(runner, step);
  }
}
