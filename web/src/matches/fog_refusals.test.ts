import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { FOG_STRIP_UNITS, fogSetup, socket, unit } from "../../test/match_host_fixture.ts";
import { WasmMatch, WasmMatchReview } from "#/wasm/awbrn_server.js";
import type { PlayerCommand } from "./match_protocol.ts";

/** An engine error as the server wasm throws it, with `message` as its text. */
function engineError(code: string, message: string): Error {
  return new Error(`AWBRN_MATCH_ERROR:${JSON.stringify({ code, message, httpStatus: 409 })}`);
}

startDurableObjectBeforeTests(exports.MatchDurableObject);

/** Blue Moon's Artillery, which Orange Star's Infantry at 3, 2 cannot see. */
const ARTILLERY = unit(6, 2, "artillery", "bm");

/** Orange Star's Infantry, as the match numbers it. */
function orangeInfantry(units: typeof FOG_STRIP_UNITS): number {
  const game = new WasmMatch(fogSetup(true, units));
  try {
    for (const { ref, location } of game.playerGameState(0).observation.units) {
      if (ref.type === "friendly" && location.type === "board") return ref.unit;
    }
    throw new Error("Orange Star has no unit on the board");
  } finally {
    game.free();
  }
}

/** What Orange Star's socket is sent for one order, on a match of `units`. */
async function answer(
  units: typeof FOG_STRIP_UNITS,
  order: (infantry: number) => PlayerCommand,
): Promise<unknown[]> {
  const command = order(orangeInfantry(units));
  const stub = exports.MatchDurableObject.get(
    exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
  );
  return runInDurableObject(stub, async (instance) => {
    instance["appendEvent"]({ kind: "setup", payload: fogSetup(true, units) });
    const { ws, sent } = socket(0, "user_os");
    await instance.webSocketMessage(ws, JSON.stringify(command));
    return sent;
  });
}

const fireAt =
  (x: number, y: number) =>
  (infantry: number): PlayerCommand => ({
    type: "moveUnit",
    unit_id: infantry,
    path: [{ x: 3, y: 2 }],
    action: { type: "attack", target: { x, y } },
  });

describe("an order refused in a fogged match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // What the socket is sent. Both refusals are worded by kind alone, so this
  // passes whatever the engine's reasons are; that the reasons themselves
  // match is pinned in crates/awbrn-server/tests/fog_refusals.rs.
  it("is answered the same whether a hidden unit stands on the target or not", async () => {
    const withoutArtillery = FOG_STRIP_UNITS.filter(
      (placed) => JSON.stringify(placed) !== JSON.stringify(ARTILLERY),
    );
    expect(FOG_STRIP_UNITS).toContainEqual(ARTILLERY);
    expect(withoutArtillery).toHaveLength(FOG_STRIP_UNITS.length - 1);

    const hidden = await answer(FOG_STRIP_UNITS, fireAt(6, 2));
    const empty = await answer(withoutArtillery, fireAt(6, 2));

    expect(hidden).toEqual([{ type: "error", message: "invalid action" }]);
    expect(empty).toEqual(hidden);
  });

  it("is told the kind of refusal and not the engine's reason", async () => {
    // An empty tile in sight: nothing hidden, so only the wording is at stake.
    const sent = await answer(FOG_STRIP_UNITS, fireAt(2, 2));
    expect(sent).toEqual([{ type: "error", message: "invalid action" }]);
  });

  it("tells a seat whose review failed the failure's code, not the engine's text", async () => {
    const setup = fogSetup();
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      const { ws, sent } = socket(0, "user_os");
      const engineText = "failed to replay event 3: invalid action: InvalidTarget(Unit(4))";
      vi.spyOn(WasmMatchReview.prototype, "seek").mockImplementation(() => {
        throw engineError("replayError", engineText);
      });
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 0, seek: 1 }),
      );
      expect(sent).toEqual([
        {
          type: "reviewFailed",
          request: "reviewSeek",
          reason: "failed",
          detail: "replayError",
          seek: 1,
        },
      ]);
    });
  });

  it("tells a seat whose socket could not open the failure's code, not the engine's text", async () => {
    const setup = fogSetup();
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      vi.spyOn(WasmMatch.prototype, "playerGameState").mockImplementation(() => {
        throw engineError("replayError", "failed to replay event 3: InvalidTarget(Unit(4))");
      });
      const response: Response = await instance["handleWebSocketUpgrade"](
        new Request("https://awbrn.test/api/matches/x/ws", {
          headers: new Headers({ Upgrade: "websocket" }),
        }),
        "user_os",
        setup,
      );
      expect([response.status, await response.text()]).toEqual([409, "replayError"]);
    });
  });
});
