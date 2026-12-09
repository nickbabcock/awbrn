import { describe, expect, expectTypeOf, it } from "vitest";
import { defaultMatchClock, type UnseededMatchSetup } from "./schemas.ts";
import {
  initialMatchConnectionMessages,
  parseReviewRequest,
  reviewRefusal,
  type ActivatePowerCommand,
  type EndTurnCommand,
  type ResignCommand,
  type LiveTransition,
  type MatchGameState,
  type MatchOverMessage,
  type MatchWebSocketMessage,
  type WasmActionResponse,
} from "./match_protocol.ts";

describe("live match commands", () => {
  it("uses the server's tagged power command", () => {
    expectTypeOf<ActivatePowerCommand>().toEqualTypeOf<{
      type: "activatePower";
      level: "cop" | "scop";
    }>();
  });

  it("uses the server's tagged end-turn command", () => {
    expectTypeOf<EndTurnCommand>().toEqualTypeOf<{ type: "endTurn" }>();
  });

  it("lets a seat resign over the same socket it plays on", () => {
    expectTypeOf<ResignCommand>().toEqualTypeOf<{ type: "resign" }>();
  });
});

const setup: UnseededMatchSetup = {
  matchId: "match_123",
  mapId: "000000162795",
  revision: 1,
  map: {
    map_format: 1,
    width: 2,
    height: 2,
    terrain: [1, 3, 2, 4],
    units: [],
    metadata: { name: "Test Map", author: "Andy", player_count: 2 },
  },
  players: [
    {
      userId: "user_1",
      factionId: 1,
      team: null,
      startingFunds: 1000,
      coId: 1,
    },
  ],
  fogEnabled: false,
  startingFunds: 1000,
  clock: defaultMatchClock,
  creatorUserId: "user_1",
};

const observation: LiveTransition["post"] = {
  ruleset: { id: "awbw", revision: "2026-07-10" },
  recipient: "p1",
  settings: {
    fog: false,
    income_per_property: 1000,
    starting_funds: 1000,
    powers: "enabled",
    tags: false,
    weather: "clear",
    lab_units: [],
    unit_bans: [],
    commander_bans: { lead: [], backup: [] },
    capture_limit: null,
    day_limit: null,
    unit_limit: null,
  },
  board: {
    width: 1,
    height: 1,
    tiles: [[{ terrain: "plain", visibility: "visible" }]],
  },
  teams: [{ id: "t1", status: "active" }],
  players: [
    {
      id: "p1",
      team: "t1",
      relation: "self",
      funds: 1000,
      status: "active",
      commanders: [{ id: "andy", active: true, power_charge: 0, power_uses: 0 }],
      power_state: { type: "none" },
    },
  ],
  turn: {
    day: 1,
    active_player: "p1",
    phase: "unit-action",
    order: ["p1"],
    position: 0,
  },
  weather: { kind: "clear", remaining_turns: 0 },
  units: [],
  match: { status: "active", own_team_offers: [] },
};

const gameState: MatchGameState = {
  viewerSlotIndex: 0,
  latestIndex: 0,
  day: 1,
  activePlayerSlot: 0,
  phase: "PlayerTurn",
  players: [{ slotIndex: 0, funds: 1000 }],
  observation,
};

describe("initial match connection messages", () => {
  it("sends the AWBW board before the connection acknowledgement", () => {
    expect(initialMatchConnectionMessages(setup, 0, gameState)).toEqual([
      {
        type: "initialBoard",
        mapId: "000000162795",
        revision: 1,
        map: setup.map,
        gameState,
      },
      {
        type: "connected",
        slotIndex: 0,
      },
    ]);
  });

  it("keeps spectator connections identified without changing the initial board", () => {
    expect(initialMatchConnectionMessages(setup, null, null)).toEqual([
      {
        type: "initialBoard",
        mapId: "000000162795",
        revision: 1,
        map: setup.map,
        gameState: null,
      },
      {
        type: "connected",
        slotIndex: null,
      },
    ]);
  });

  it("sends a fog spectator notice before the connection acknowledgement", () => {
    expect(
      initialMatchConnectionMessages(setup, null, null, {
        type: "spectatorNotice",
        fogActive: true,
      }),
    ).toEqual([
      {
        type: "initialBoard",
        mapId: "000000162795",
        revision: 1,
        map: setup.map,
        gameState: null,
      },
      {
        type: "spectatorNotice",
        fogActive: true,
      },
      {
        type: "connected",
        slotIndex: null,
      },
    ]);
  });
});

describe("wasm action responses", () => {
  it("keeps route-ready websocket messages typed", () => {
    const response: WasmActionResponse = {
      storedActionEvent: {
        player: 0,
        command: { type: "endTurn" },
        random: [],
      },
      playerMessagesBySlot: {
        "0": {
          type: "playerUpdate",
          index: 1,
          boundary: { day: 2, actingSlot: 0, activeSlot: 1 },
          activePlayerSlot: 1,
          phase: "PlayerTurn",
          players: [{ slotIndex: 0, funds: 900 }],
          transition: { post: observation, events: [] },
        },
      },
    };

    expect(response.playerMessagesBySlot["0"]).toMatchObject({
      type: "playerUpdate",
      boundary: { day: 2 },
      activePlayerSlot: 1,
      players: [{ slotIndex: 0, funds: 900 }],
    });
  });
});

describe("questions about a match's past", () => {
  const read = (message: unknown) => parseReviewRequest(message)?.request;

  it("reads a request for the outline", () => {
    expect(read({ type: "reviewOutline" })).toEqual({ type: "reviewOutline" });
  });

  it("reads a request for one boundary", () => {
    expect(read({ type: "reviewSeek", index: 12, seek: 4 })).toEqual({
      type: "reviewSeek",
      index: 12,
      seek: 4,
    });
  });

  it("reads a request for the match as it stands", () => {
    expect(read({ type: "reviewSeek", index: null, seek: 5 })).toEqual({
      type: "reviewSeek",
      index: null,
      seek: 5,
    });
  });

  it("refuses a boundary that is not a count of actions, as the question it was", () => {
    // A websocket carries whatever the far end writes, and the count reaches
    // the engine as an index into the log.
    for (const index of [-1, 1.5, Number.NaN, "3", undefined]) {
      // It still says which seek it was, so the page hears its refusal.
      expect(parseReviewRequest({ type: "reviewSeek", index, seek: 2 })).toEqual({
        type: "reviewSeek",
        seek: 2,
        request: null,
      });
    }
  });

  it("refuses a seek that does not say which it is", () => {
    for (const seek of [-1, 1.5, "2", null, undefined]) {
      expect(parseReviewRequest({ type: "reviewSeek", index: 1, seek })).toEqual({
        type: "reviewSeek",
        request: null,
      });
    }
  });

  it("reads a request for a run of the log, and never the seat it names", () => {
    // The seat is the one the connection signed in as. A seat written into
    // the message is not carried on to the host at all.
    expect(read({ type: "reviewSummaries", first: 3, last: 9, slotIndex: 1, slot: 1 })).toEqual({
      type: "reviewSummaries",
      first: 3,
      last: 9,
    });
  });

  it("refuses a run that is not two counts of actions in order, as the question it was", () => {
    for (const [first, last] of [
      [-1, 3],
      [4, 3],
      [1.5, 3],
      [1, "3"],
      [Number.NaN, 3],
      [undefined, 3],
    ]) {
      expect(parseReviewRequest({ type: "reviewSummaries", first, last })).toEqual({
        type: "reviewSummaries",
        request: null,
      });
    }
  });

  it("leaves every order alone", () => {
    expect(parseReviewRequest({ type: "endTurn" })).toBeNull();
    expect(
      parseReviewRequest({ type: "build", position: { x: 1, y: 1 }, unit_type: "infantry" }),
    ).toBeNull();
    expect(parseReviewRequest(null)).toBeNull();
    expect(parseReviewRequest("reviewOutline")).toBeNull();
  });

  it("answers an unanswered question as the question it was", () => {
    expect(
      reviewRefusal({ type: "reviewSeek", seek: 3 }, 1, "failed", "the log does not replay"),
    ).toEqual({
      type: "reviewFailed",
      request: "reviewSeek",
      reason: "failed",
      detail: "the log does not replay",
      seek: 3,
    });
    expect(reviewRefusal({ type: "reviewOutline" }, null, "refused")).toEqual({
      type: "reviewFailed",
      request: "reviewOutline",
      reason: "refused",
    });
    // A run the match will not say is withheld, which is no failure; a run
    // it could not say failed.
    expect(reviewRefusal({ type: "reviewSummaries" }, null, "refused")).toEqual({
      type: "reviewSummaries",
      slotIndex: null,
      outcome: "withheld",
    });
    expect(
      reviewRefusal({ type: "reviewSummaries" }, 1, "failed", "the log does not replay"),
    ).toEqual({
      type: "reviewSummaries",
      slotIndex: 1,
      outcome: "failed",
    });
  });
});

describe("the end of a match", () => {
  it("carries every seat's result to whoever is watching", () => {
    const message: MatchOverMessage = {
      type: "matchOver",
      results: {
        seats: [
          { slotIndex: 0, teamId: "0", outcome: "win", placement: 1, status: "active" },
          {
            slotIndex: 1,
            teamId: "1",
            outcome: "loss",
            placement: 2,
            reason: "resignation",
            status: "resigned",
          },
        ],
      },
    };

    // The result reaches the page over the same socket the match was played
    // on, so it has to be one of the messages that socket carries.
    expectTypeOf(message).toMatchTypeOf<MatchWebSocketMessage>();
    expect(message.results.seats.map((seat) => seat.outcome)).toEqual(["win", "loss"]);
  });
});
