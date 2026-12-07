import { describe, expect, it } from "vitest";
import { LatestSeek } from "#/components/latest_seek.ts";
import type { GameRunner } from "#/engine/game_runner.ts";
import { jumpMove, REPLAY_MOVES, runMove, stepMove, type ReplayMove } from "./replay_moves.ts";

/** A runner that writes down what it was asked, failing where told to. */
function recordingRunner(failOn?: string) {
  const calls: string[] = [];
  const answer = (call: string) => {
    calls.push(call);
    return call === failOn ? Promise.reject(new Error(call)) : Promise.resolve();
  };
  const runner = {
    replaySeek: (index: number) => answer(`seek ${index}`),
    replayJump: (index: number) => answer(`jump ${index}`),
    replayStep: (delta: number) => answer(`step ${delta}`),
    replayStepTurn: (delta: number) => answer(`turn ${delta}`),
  } as unknown as GameRunner;
  return { runner, calls };
}

/** The moves a queue sends while one is out and the rest are pressed behind it. */
function sentFor(moves: ReplayMove[]): ReplayMove[] {
  const sent: ReplayMove[] = [];
  const seek = new LatestSeek<ReplayMove>(
    (move) => {
      sent.push(move);
      return true;
    },
    undefined,
    REPLAY_MOVES,
  );
  for (const move of moves) seek.request(move);
  seek.settle();
  return sent;
}

describe("replay moves pressed faster than the board answers", () => {
  it("adds up steps of one kind, and keeps steps of two kinds in order", async () => {
    const sent = sentFor([
      stepMove("action", 1),
      stepMove("action", 1),
      stepMove("action", 1),
      stepMove("turn", 1),
      stepMove("action", -1),
    ]);
    expect(sent).toHaveLength(2);
    const { runner, calls } = recordingRunner();
    await runMove(runner, sent[1] as Exclude<ReplayMove, number>, () => {});
    expect(calls).toEqual(["step 2", "turn 1", "step -1"]);
  });

  it("steps on from a jump pressed before the steps, rather than dropping it", async () => {
    const sent = sentFor([
      stepMove("action", 1),
      jumpMove((runner) => runner.replaySeek(0)),
      stepMove("action", 1),
      stepMove("action", 1),
      stepMove("action", 1),
    ]);
    const { runner, calls } = recordingRunner();
    await runMove(runner, sent[1] as Exclude<ReplayMove, number>, () => {});
    expect(calls).toEqual(["seek 0", "step 3"]);
  });

  it("keeps steps back and forth in order, as a step back at the start goes nowhere", async () => {
    // From the first action: forward, back, back, forward. One at a time
    // that is 1, 0, 0 (back from the first goes nowhere), 1.
    const sent = sentFor([
      stepMove("action", 1),
      stepMove("action", -1),
      stepMove("action", -1),
      stepMove("action", 1),
    ]);
    const { runner, calls } = recordingRunner();
    await runMove(runner, sent[1] as Exclude<ReplayMove, number>, () => {});
    expect(calls).toEqual(["step -2", "step 1"]);
  });

  it("lets a jump replace the steps waiting before it", async () => {
    const sent = sentFor([
      stepMove("action", 1),
      stepMove("action", 4),
      jumpMove((runner) => runner.replaySeek(9)),
    ]);
    const { runner, calls } = recordingRunner();
    await runMove(runner, sent[1] as Exclude<ReplayMove, number>, () => {});
    expect(calls).toEqual(["seek 9"]);
  });

  it("steps on from the place a dragged thumb left the board, not from where it was", async () => {
    const sent = sentFor([1, 7, stepMove("action", 1), stepMove("action", 1)]);
    const { runner, calls } = recordingRunner();
    await runMove(runner, sent[1] as Exclude<ReplayMove, number>, () => {});
    expect(calls).toEqual(["jump 7", "step 2"]);
  });

  const move = {
    jump: null,
    steps: [
      { by: "action", delta: 3 },
      { by: "turn", delta: 2 },
    ],
  } as const;
  it.each([
    ["step 3", move],
    ["turn 2", { jump: null, steps: [{ by: "turn", delta: 2 }] }],
  ])(
    "leaves what is left of a move from a part that failed (%s), for a retry",
    async (failOn, rest) => {
      const { runner } = recordingRunner(failOn);
      let left: ReplayMove | null = null;
      await expect(
        runMove(runner, move, (rest) => {
          left = rest;
        }),
      ).rejects.toThrow(failOn);
      expect(left).toEqual(rest);
    },
  );
});
