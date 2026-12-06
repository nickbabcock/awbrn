import { describe, expect, it, vi } from "vitest";
import type { MatchBoardKey } from "#/engine/game_runner.ts";
import type { Observation, ObservedTransition } from "#/wasm/awbrn_server.js";
import {
  afterReviewFailed,
  boardArrived,
  handBoardBack,
  liveActiveSlot,
  movesOutline,
  nextTurnStart,
  previousTurnStart,
  REVIEW_FAILED_WORDS,
  REVIEW_REFUSED_WORDS,
  stepTarget,
  turnStart,
  type ReviewFailedState,
} from "./match_review";
import {
  initialMatchConnectionMessages,
  type MatchWebSocketMessage,
  type ReviewBoundary,
} from "./match_protocol";

/** Two seats, three actions each, over two days. */
function outline(): ReviewBoundary[] {
  const turns: [number, number][] = [
    [1, 0],
    [1, 1],
    [2, 0],
    [2, 1],
  ];
  return turns.flatMap(([day, activeSlot]) =>
    Array.from({ length: 3 }, () => ({ day, actingSlot: activeSlot, activeSlot })),
  );
}

describe("reading a match outline", () => {
  it("finds the boundary a turn began at", () => {
    expect(turnStart(outline(), 5)).toBe(3);
    expect(turnStart(outline(), 3)).toBe(3);
    expect(turnStart(outline(), 0)).toBe(0);
  });

  it("steps on to the first boundary of the next turn", () => {
    expect(nextTurnStart(outline(), 0)).toBe(3);
    expect(nextTurnStart(outline(), 4)).toBe(6);
  });

  it("has nothing after the last turn", () => {
    expect(nextTurnStart(outline(), 11)).toBeNull();
  });

  it("steps back from the middle of a turn to that turn's start", () => {
    expect(previousTurnStart(outline(), 4)).toBe(3);
  });

  it("steps back from the start of a turn to the turn before it", () => {
    expect(previousTurnStart(outline(), 3)).toBe(0);
  });

  it("has nothing before the first turn", () => {
    expect(previousTurnStart(outline(), 0)).toBeNull();
  });

  it("tells two turns of the same seat on different days apart", () => {
    const boundaries: ReviewBoundary[] = [
      { day: 1, actingSlot: null, activeSlot: 0 },
      { day: 2, actingSlot: 0, activeSlot: 0 },
    ];
    expect(nextTurnStart(boundaries, 0)).toBe(1);
  });

  it("does not step on past the last turn of a finished match", () => {
    const boundaries: ReviewBoundary[] = [
      { day: 1, actingSlot: null, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: null },
    ];
    expect(nextTurnStart(boundaries, 0)).toBeNull();
    expect(nextTurnStart(boundaries, 2)).toBeNull();
    expect(previousTurnStart(boundaries, 2)).toBe(0);
    expect(stepTarget(boundaries, 0, "turn", 1)).toBeNull();
  });

  it("reads a match nobody has played yet", () => {
    const boundaries: ReviewBoundary[] = [{ day: 1, actingSlot: null, activeSlot: 0 }];
    expect(nextTurnStart(boundaries, 0)).toBeNull();
    expect(previousTurnStart(boundaries, 0)).toBeNull();
  });
});

describe("stepping through a match", () => {
  it("counts actions", () => {
    expect(stepTarget(outline(), 5, "action", 1)).toBe(6);
    expect(stepTarget(outline(), 5, "action", -1)).toBe(4);
  });

  it("stops at either end rather than running off it", () => {
    expect(stepTarget(outline(), 0, "action", -1)).toBeNull();
    expect(stepTarget(outline(), 11, "action", 1)).toBeNull();
  });

  it("crosses turns", () => {
    expect(stepTarget(outline(), 4, "turn", 1)).toBe(6);
    expect(stepTarget(outline(), 4, "turn", -1)).toBe(3);
  });

  it("has no turn to cross to at either end", () => {
    expect(stepTarget(outline(), 0, "turn", -1)).toBeNull();
    expect(stepTarget(outline(), 11, "turn", 1)).toBeNull();
  });
});

describe("a connection's board arriving", () => {
  const board = { matchId: "m" } as MatchBoardKey;
  const message = (gameState: unknown) =>
    ({ type: "initialBoard", map: {}, gameState }) as unknown as Parameters<typeof boardArrived>[2];

  it("holds the moves sent after a live board for that board", () => {
    const runner = { expectBaseline: vi.fn() };
    boardArrived(runner, board, message({ observation: {} }));
    expect(runner.expectBaseline).toHaveBeenCalledWith(board);
  });

  it("holds nothing for a map alone, which no moves follow", () => {
    const runner = { expectBaseline: vi.fn() };
    boardArrived(runner, board, message(null));
    expect(runner.expectBaseline).not.toHaveBeenCalled();
  });
});

describe("giving a read board back to play", () => {
  const board = { matchId: "m", slot: 0 } as unknown as MatchBoardKey;
  const boardAt = (day: number) => ({ day }) as unknown as Observation;

  it("puts on the live board as it stands once the engine has left, not as it was asked", async () => {
    let live: Observation | null = boardAt(1);
    const shown: ObservedTransition[] = [];
    let left = () => {};
    const engine = {
      exitBoardReview: () => new Promise<void>((resolve) => (left = resolve)),
      applyLiveTransition: async (_: MatchBoardKey, transition: ObservedTransition) => {
        shown.push(transition);
      },
    };

    const handedBack = handBoardBack(engine, board, () => live);
    // The turn comes back while the engine is still leaving the reading,
    // and goes on the board the ordinary way.
    const turn = { post: boardAt(2), events: [] } as ObservedTransition;
    live = turn.post;
    await engine.applyLiveTransition(board, turn);
    left();
    await handedBack;

    expect(shown.map(({ post }) => post)).toEqual([boardAt(2), boardAt(2)]);
  });

  it("fails rather than leave an empty board", async () => {
    const engine = {
      exitBoardReview: async () => {},
      applyLiveTransition: async () => {},
    };
    await expect(handBoardBack(engine, board, () => null)).rejects.toThrow();
  });
});

describe("asking for the outline again", () => {
  const setup = { mapId: 1, revision: 1, map: {} } as unknown as Parameters<
    typeof initialMatchConnectionMessages
  >[0];
  const asks = (messages: MatchWebSocketMessage[]) => messages.filter(movesOutline).length;

  it("asks once for each connection, whose board is sent again", () => {
    // A reconnect, or a hotseat handoff to the next seat, opens with the board.
    expect(asks(initialMatchConnectionMessages(setup, 0, null))).toBe(1);
    expect(asks(initialMatchConnectionMessages(setup, 1, null))).toBe(1);
    expect(
      asks(
        initialMatchConnectionMessages(setup, null, null, {
          type: "spectatorNotice",
          fogActive: true,
        }),
      ),
    ).toBe(1);
  });

  it("asks after a move made live, and not on what makes none", () => {
    expect(movesOutline({ type: "playerUpdate" } as MatchWebSocketMessage)).toBe(true);
    // Somebody watching is sent a state only as an action lands.
    expect(
      movesOutline({ type: "spectatorState", transition: {} } as unknown as MatchWebSocketMessage),
    ).toBe(true);
    expect(movesOutline({ type: "connected", slotIndex: 0 })).toBe(false);
  });
});

describe("whose turn a live message says it is", () => {
  const gameState = (activePlayerSlot: number) =>
    ({ day: 2, activePlayerSlot, phase: "PlayerTurn", players: [] }) as unknown as NonNullable<
      Extract<MatchWebSocketMessage, { type: "initialBoard" }>["gameState"]
    >;

  it("moves a seat on with its own update", () => {
    expect(
      liveActiveSlot({ type: "playerUpdate", activePlayerSlot: 1 } as MatchWebSocketMessage),
    ).toBe(1);
  });

  it("moves somebody watching an open match on with the spectator state", () => {
    // The turn ended: the state that carries the action names the next seat.
    expect(
      liveActiveSlot({
        type: "spectatorState",
        activePlayerSlot: 1,
        transition: {},
      } as unknown as MatchWebSocketMessage),
    ).toBe(1);
  });

  it("opens on the board's turn, and leaves it to what follows", () => {
    const [board, ...rest] = initialMatchConnectionMessages(
      { mapId: 1, revision: 1, map: {} } as unknown as Parameters<
        typeof initialMatchConnectionMessages
      >[0],
      null,
      gameState(1),
    );
    expect(liveActiveSlot(board!)).toBe(1);
    expect(rest.map(liveActiveSlot)).toEqual([undefined]);
  });

  it("says nothing to somebody watching in fog", () => {
    // Fog sends a watcher the notice alone: the turn it opened on stands.
    expect(liveActiveSlot({ type: "spectatorNotice", fogActive: true })).toBeUndefined();
    expect(
      liveActiveSlot({ type: "clock", activeSlot: 1 } as unknown as MatchWebSocketMessage),
    ).toBeUndefined();
  });
});

describe("a question about the past that went unanswered", () => {
  const at = (state: Partial<ReviewFailedState>): ReviewFailedState => ({
    isReviewing: true,
    hasHeldStep: false,
    wasReturning: false,
    isReviewShown: true,
    isAnswerComing: false,
    ...state,
  });
  const plan = (
    dropHeldStep: boolean,
    releaseKeys: boolean,
    putBack: boolean,
    words = REVIEW_FAILED_WORDS,
  ) => ({ dropHeldStep, releaseKeys, putBack, words });

  it.each([
    // The outline the page asked for on its own: nothing waits on it.
    ["an outline nobody waits on, live", "reviewOutline", at({ isReviewing: false }), null],
    ["an outline nobody waits on, reading", "reviewOutline", at({}), null],
    [
      "an outline a step waits on, outside a reading",
      "reviewOutline",
      at({ isReviewing: false, hasHeldStep: true }),
      null,
    ],
    // A step held for the outline: the reading that could not begin ends.
    [
      "an outline a step waits on, before any moment",
      "reviewOutline",
      at({ hasHeldStep: true, isReviewShown: false }),
      plan(true, true, true),
    ],
    [
      "an outline a step waits on, with a moment shown",
      "reviewOutline",
      at({ hasHeldStep: true }),
      plan(true, true, false),
    ],
    [
      "an outline a step waits on, with a seek still out",
      "reviewOutline",
      at({ hasHeldStep: true, isReviewShown: false, isAnswerComing: true }),
      plan(true, false, false),
    ],
    // A seek: the keys come back once nothing more is coming.
    ["a seek with a moment shown", "reviewSeek", at({}), plan(false, true, false)],
    [
      "a seek before any moment",
      "reviewSeek",
      at({ isReviewShown: false }),
      plan(false, true, true),
    ],
    [
      "a seek back to the live board",
      "reviewSeek",
      at({ wasReturning: true }),
      plan(false, true, true),
    ],
    [
      "a seek with another still out",
      "reviewSeek",
      at({ wasReturning: true, isReviewShown: false, isAnswerComing: true }),
      plan(false, false, false),
    ],
  ] as const)("%s", (_, request, state, expected) => {
    expect(afterReviewFailed({ request, reason: "failed" }, state)).toEqual(expected);
  });

  it("says a match that will not be read back apart from a moment it could not show", () => {
    expect(afterReviewFailed({ request: "reviewSeek", reason: "refused" }, at({}))?.words).toBe(
      REVIEW_REFUSED_WORDS,
    );
    expect(afterReviewFailed({ request: "reviewSeek", reason: "failed" }, at({}))?.words).toBe(
      REVIEW_FAILED_WORDS,
    );
    expect(REVIEW_REFUSED_WORDS).not.toBe(REVIEW_FAILED_WORDS);
  });
});
