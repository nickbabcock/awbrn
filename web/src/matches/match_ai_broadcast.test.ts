import { describe, expect, it } from "vitest";
import map178597 from "../../../assets/maps/178597.json";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { importAwbwMapDocument, initSync, WasmMatch } from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";

initSync({ module: serverWasmModule });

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
    rngSeed: 1,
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
    expect(message.gameState.observation.recipient).toBeUndefined();
    // The legacy arrays are a seat's alone.
    expect(message.gameState).not.toHaveProperty("units");
    expect(message.gameState).not.toHaveProperty("terrain");
    expect(message.transition?.post.recipient).toBeUndefined();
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
      rngSeed: 1,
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
