/**
 * What a match reports to the global database, against a real one: its result
 * when it ends, and its turn when that opens.
 */

import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import {
  CROWDED_ARMIES,
  crowdedAwbwMap,
  fogSetup,
  socket,
  TEST_RNG_SEED,
} from "../../test/match_host_fixture.ts";
import { insertMatchRow } from "../../test/match_row.ts";
import { matches, matchResults } from "#/db/global.ts";
import { awbrnMapDocumentSchema } from "#/maps/map_document.ts";
import { importAwbwMapDocument } from "#/wasm/awbrn_server.js";
import { defaultMatchClock, type MatchSetup } from "./schemas.ts";

const db = drizzle(env.DB);
const HOST = "publication-host";

function crowdedSetup(): MatchSetup {
  return {
    matchId: "crowdedmatch1",
    mapId: "crowdedmap01",
    revision: 1,
    map: awbrnMapDocumentSchema.parse(importAwbwMapDocument(crowdedAwbwMap()).document),
    players: CROWDED_ARMIES.map(({ factionId }) => ({
      userId: HOST,
      factionId,
      team: null,
      startingFunds: 0,
      coId: 1,
    })),
    fogEnabled: false,
    startingFunds: 0,
    clock: defaultMatchClock,
    creatorUserId: HOST,
    rngSeed: TEST_RNG_SEED,
  };
}

startDurableObjectBeforeTests(env.MATCHES);

describe("a match reporting to the global database", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("records the result of every seat of a sixteen-player match", async () => {
    const setup = crowdedSetup();
    await insertMatchRow(setup);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      const game = instance["loadGame"]()!;
      for (let slotIndex = 1; slotIndex < setup.players.length; slotIndex += 1) {
        const { storedActionEvent } = game.process_action(slotIndex, { type: "resign" });
        instance["appendEvent"]({ kind: "action", payload: storedActionEvent });
      }
      await instance["recordResultIfFinished"](setup);
    });

    const seats = await db
      .select({ slotIndex: matchResults.slotIndex, outcome: matchResults.outcome })
      .from(matchResults)
      .where(eq(matchResults.matchId, setup.matchId))
      .orderBy(matchResults.slotIndex);
    expect(seats).toEqual(
      setup.players.map((_, slotIndex) => ({
        slotIndex,
        outcome: slotIndex === 0 ? "win" : "loss",
      })),
    );
    const row = await db
      .select({ phase: matches.phase })
      .from(matches)
      .where(eq(matches.id, setup.matchId))
      .get();
    expect(row?.phase).toBe("completed");
  });

  it.each([
    { how: "ends their turn", hasTimeLeft: true },
    { how: "orders after their clock ran out", hasTimeLeft: false },
  ])("tells the next player soon when a player $how and the write fails", async (row) => {
    // Ahead of real time, so the alarm waits for the test to run it.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 365 * 24 * 60 * 60_000 });
    const setup = { ...crowdedSetup(), matchId: `retry${row.hasTimeLeft ? "end" : "out"}00001` };
    await insertMatchRow(setup);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    const announce = vi.fn(async (..._told: unknown[]) => {});

    await runInDurableObject(stub, async (instance, state) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      const { deadlineAt } = instance["clockState"](setup, instance["loadGame"]()!)!;
      if (!row.hasTimeLeft) vi.setSystemTime(deadlineAt);
      instance["announceTurnChange"] = announce;
      vi.spyOn(instance["env"].DB, "prepare").mockImplementationOnce(() => {
        throw new Error("the global database is down");
      });

      const { ws } = socket(0, HOST);
      await instance.webSocketMessage(ws, JSON.stringify({ type: "endTurn" }));
      await vi.waitFor(async () => {
        // `vi.waitFor` moves the faked clock on.
        expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 2_000);
      });
      expect(announce).not.toHaveBeenCalled();
    });
    await runDurableObjectAlarm(stub);

    expect(announce.mock.calls).toEqual([
      [expect.anything(), null, expect.objectContaining({ activeSlotIndex: 1 }), "Match"],
    ]);
    const published = await db
      .select({ activeSlotIndex: matches.activeSlotIndex })
      .from(matches)
      .where(eq(matches.id, setup.matchId))
      .get();
    expect(published).toEqual({ activeSlotIndex: 1 });
  });

  it("announces a turn once, though the match is read back from its log in between", async () => {
    // A moment with milliseconds in it, which the log has to keep.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-28T18:00:00.789Z") });
    const setup = fogSetup(false);
    await insertMatchRow(setup);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      const announce = vi.fn(async () => {});
      instance["announceTurnChange"] = announce;

      const game = instance["loadGame"]()!;
      // The first reading makes the running total the action is then added to.
      const opening = instance["clockState"](setup, game);
      vi.setSystemTime(new Date("2026-08-28T18:01:00.456Z"));
      const { storedActionEvent } = game.process_action(0, { type: "endTurn" });
      instance["appendEvent"]({ kind: "action", payload: storedActionEvent });
      const live = instance["clockState"](setup, game);
      expect(live).not.toEqual(opening);
      await instance["publishTurnState"](setup);

      instance["restoreGameFromPersistedEvents"]();
      expect(instance["clockState"](setup, instance["loadGame"]()!)).toEqual(live);
      await instance["publishTurnState"](setup);
      expect(announce).toHaveBeenCalledOnce();
    });
  });
});
