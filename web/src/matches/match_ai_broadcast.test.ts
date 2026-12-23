import { describe, expect, it } from "vitest";
import map178597 from "../../../assets/maps/178597.json";
import sahara from "../../../assets/maps/30765.json";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { importAwbwMapDocument, initSync, WasmMatch } from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";

initSync({ module: serverWasmModule });

/** A fixed seed, so a seat the server plays decides the same way every run. */
const SEED_ONE = "0000000000000001".repeat(2);

/** A two-seat match on a real map, with or without fog. */
function newMatch(fogEnabled: boolean): WasmMatch {
  const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(map178597));
  return new WasmMatch({
    map: document,
    players: [
      { factionId: 1, team: null, startingFunds: 10_000, coId: 1 },
      { factionId: 2, team: null, startingFunds: 10_000, coId: 2 },
    ],
    fogEnabled,
    startingFunds: 10_000,
    rngSeed: SEED_ONE,
  });
}

describe("what somebody watching is sent of an action", () => {
  it("is nothing in a fogged match", () => {
    // They were told once, as they connected, that the match shows them
    // nothing. A notice for each action would count the seats' actions.
    const response = newMatch(true).process_action(0, { type: "endTurn" });
    expect(response.spectatorMessage).toBeUndefined();
  });

  it("is the public board alone in an open match", () => {
    const response = newMatch(false).process_action(0, { type: "endTurn" });
    const message = response.spectatorMessage;
    expect(message?.type).toBe("spectatorState");
    if (message?.type !== "spectatorState") return;
    // The board goes once, as the action's post-state, with no seat's view.
    expect(message).not.toHaveProperty("gameState");
    expect(message.transition.post.recipient).toBeUndefined();
    expect(message.activePlayerSlot).toBe(1);
  });
});

describe("what a seat is sent of an action", () => {
  it("names the funds its own board shows it, its own always and another's only without fog", () => {
    for (const fogEnabled of [true, false]) {
      const { playerMessagesBySlot } = newMatch(fogEnabled).process_action(0, { type: "endTurn" });
      expect(Object.keys(playerMessagesBySlot).sort()).toEqual(["0", "1"]);
      for (const [slot, message] of Object.entries(playerMessagesBySlot)) {
        const own = Number(slot);
        expect(message.players.map((player) => player.slotIndex).sort()).toEqual([0, 1]);
        for (const player of message.players) {
          if (player.slotIndex === own || !fogEnabled) {
            expect(player.funds).toEqual(expect.any(Number));
          } else {
            expect(player.funds).toBeNull();
          }
        }
      }
    }
  });
});

describe("a board as the page is handed it", () => {
  it("names a neutral property's owner as null, and a tile nobody can own with no owner", () => {
    // Sahara opens with neutral cities between the two armies.
    const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(sahara));
    const match = new WasmMatch({
      map: document,
      players: [
        { factionId: 1, team: null, startingFunds: 0, coId: 1 },
        { factionId: 2, team: null, startingFunds: 0, coId: 2 },
      ],
      fogEnabled: false,
      startingFunds: 0,
      rngSeed: SEED_ONE,
    });
    const { observation } = match.playerGameState(0);
    match.free();
    const tiles = observation.board.tiles.flat() as unknown as Record<string, unknown>[];
    const neutral = tiles.filter((tile) => tile.terrain === "city" && tile.owner === null);
    expect(neutral.length).toBeGreaterThan(0);
    for (const tile of neutral) expect(tile).toHaveProperty("capture_points");
    const plains = tiles.filter((tile) => tile.terrain === "plain");
    expect(plains.length).toBeGreaterThan(0);
    for (const tile of plains) expect(tile).not.toHaveProperty("owner");
    // No limit is null too, as the schema has it.
    expect(observation.settings).toMatchObject({
      capture_limit: null,
      day_limit: null,
      unit_limit: null,
    });
  });
});

describe("AI match action responses", () => {
  it("includes the human recipient when the server plays a turn", () => {
    const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(map178597));
    const match = new WasmMatch({
      map: document,
      players: [
        { factionId: 1, team: null, startingFunds: 10_000, coId: 1 },
        {
          factionId: 2,
          team: null,
          startingFunds: 10_000,
          coId: 2,
          aiProfileId: "ai-easy-v2",
        },
      ],
      fogEnabled: false,
      startingFunds: 10_000,
      rngSeed: SEED_ONE,
    });

    match.process_action(0, { type: "endTurn" });
    const aiTurn = match.runAiTurn(1);

    expect(aiTurn.actions.length).toBeGreaterThan(0);
    for (const response of aiTurn.actions) {
      expect(response.playerMessagesBySlot).not.toBeInstanceOf(Map);
      expect(response.playerMessagesBySlot["0"]).toMatchObject({
        type: "playerUpdate",
      });
    }
  });
});
