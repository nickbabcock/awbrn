/**
 * What a match reports to the global database, against a real one: its result
 * when it ends.
 */

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { CROWDED_ARMIES, crowdedAwbwMap, TEST_RNG_SEED } from "../../test/match_host_fixture.ts";
import { maps, mapRevisions, matches, matchResults, user } from "#/db/global.ts";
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

/** The match's row in the global database, as it stands once it has started. */
async function insertActiveMatch(setup: MatchSetup): Promise<void> {
  const now = new Date();
  await db.batch([
    db.insert(user).values({
      id: HOST,
      name: "Host",
      email: "publication-host@example.com",
      emailVerified: true,
      updatedAt: now,
    }),
    db.insert(maps).values({
      id: setup.mapId,
      name: "Crowd",
      author: "test",
      currentRevision: 1,
      updatedAt: now,
    }),
    db.insert(mapRevisions).values({
      mapId: setup.mapId,
      revision: 1,
      contentHash: "crowd",
      width: setup.map.width,
      height: setup.map.height,
      playerCount: setup.players.length,
      propertySignature: "p",
      unitSignature: "u",
    }),
    db.insert(matches).values({
      id: setup.matchId,
      name: "Crowd",
      phase: "active",
      creatorUserId: HOST,
      mapId: setup.mapId,
      mapRevision: 1,
      maxPlayers: setup.players.length,
      isPrivate: false,
      settings: {
        fogEnabled: false,
        startingFunds: 0,
        hotseatEnabled: true,
        bannedCoIds: [],
        clock: setup.clock,
      },
      updatedAt: now,
    }),
  ]);
}

startDurableObjectBeforeTests(env.MATCHES);

describe("a match reporting to the global database", () => {
  it("records the result of every seat of a sixteen-player match", async () => {
    const setup = crowdedSetup();
    await insertActiveMatch(setup);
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
});
