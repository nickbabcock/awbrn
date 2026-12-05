import { describe, expect, it } from "vitest";
import type { MatchBoardKey } from "#/engine/game_runner.ts";
import type { Observation, ObservedTransition } from "#/wasm/awbrn_server.js";
import {
  handBoardBack,
  liveActiveSlot,
  movesOutline,
  nextTurnStart,
  previousTurnStart,
  stepTarget,
  turnStart,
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
    expect(
      movesOutline({ type: "spectatorState", transition: {} } as unknown as MatchWebSocketMessage),
    ).toBe(true);
    expect(movesOutline({ type: "spectatorState" } as unknown as MatchWebSocketMessage)).toBe(
      false,
    );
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
        gameState: gameState(1),
        transition: {},
      } as unknown as MatchWebSocketMessage),
    ).toBe(1);
    // The state a watcher opens on, before any action, says it too.
    expect(
      liveActiveSlot({
        type: "spectatorState",
        gameState: gameState(0),
      } as unknown as MatchWebSocketMessage),
    ).toBe(0);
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
