import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { fogSetup, unit } from "../../test/match_host_fixture.ts";
import { matchEventsTable } from "#/db/match.ts";
import { WasmMatch, WasmMatchReview } from "#/wasm/awbrn_server.js";
import type { MatchDurableObject } from "./match_durable_object.ts";
import type { PlayerCommand } from "./match_protocol.ts";
import { newMatchRngSeed, unseededMatchSetup } from "./match_seed.ts";
import { MATCH_RNG_SEED_PATTERN, matchSetupSchema, type MatchSetup } from "./schemas.ts";

startDurableObjectBeforeTests(env.MATCHES);

/** Columns where an Orange Star Infantry stands over a Blue Moon one. */
const COLUMNS = [2, 4, 6, 8, 10];

/** A plain in the open, where every Orange Star Infantry can hit the one beneath it. */
function duelSetup(): MatchSetup {
  return fogSetup(
    false,
    COLUMNS.flatMap((x) => [unit(x, 1, "infantry", "os"), unit(x, 2, "infantry", "bm")]),
  );
}

function attackAt(game: WasmMatch, x: number): PlayerCommand {
  const attacker = game
    .playerGameState(0)
    .observation.units.find(
      ({ ref, location }) =>
        ref.type === "friendly" &&
        location.type === "board" &&
        location.position[0] === x &&
        location.position[1] === 1,
    );
  if (attacker?.ref.type !== "friendly") {
    throw new Error(`no Orange Star unit at ${x}, 1`);
  }
  return {
    type: "moveUnit",
    unit_id: attacker.ref.unit,
    path: [{ x, y: 1 }],
    action: { type: "attack", target: { x, y: 2 } },
  };
}

/** Every attack the setup allows, and the luck each one rolled. */
function rolls(game: WasmMatch): unknown[] {
  return COLUMNS.map((x) => game.process_action(0, attackAt(game, x)).storedActionEvent.random);
}

function stubFor(name: string): DurableObjectStub<MatchDurableObject> {
  return env.MATCHES.get(env.MATCHES.idFromName(`seed-${name}-${crypto.randomUUID()}`));
}

/** Start a match the way every lobby, pairing and rematch does. */
async function startMatch(setup: MatchSetup): Promise<DurableObjectStub<MatchDurableObject>> {
  const stub = stubFor(setup.matchId);
  const started = await stub.initializeMatch(setup);
  expect(started.ok).toBe(true);
  return stub;
}

function storedSetup(stub: DurableObjectStub<MatchDurableObject>): Promise<MatchSetup | null> {
  return runInDurableObject(stub, (instance) => instance["readSetupEvent"]());
}

describe("a match's secret seed", () => {
  it("is 64 lowercase hex digits from the platform's random source, fresh every time", () => {
    const seeds = new Set(Array.from({ length: 64 }, () => newMatchRngSeed()));
    expect(seeds.size).toBe(64);
    for (const seed of seeds) {
      expect(seed).toMatch(MATCH_RNG_SEED_PATTERN);
    }
  });

  it("is checked as the setup is read", () => {
    const setup = duelSetup();
    expect(matchSetupSchema.safeParse({ ...setup, rngSeed: newMatchRngSeed() }).success).toBe(true);
    for (const bad of [1, "", "ab", "A".repeat(64), "g".repeat(64), "0".repeat(65)]) {
      expect(matchSetupSchema.safeParse({ ...setup, rngSeed: bad }).success).toBe(false);
    }
  });

  it("is made by the match host as the match starts, and differs between matches", async () => {
    const a = await storedSetup(await startMatch(duelSetup()));
    const b = await storedSetup(await startMatch(duelSetup()));

    expect(a?.rngSeed).toMatch(MATCH_RNG_SEED_PATTERN);
    expect(b?.rngSeed).toMatch(MATCH_RNG_SEED_PATTERN);
    expect(a?.rngSeed).not.toBe(b?.rngSeed);
  });

  it("is not one the caller gets to choose", async () => {
    const chosen = "0".repeat(64);
    const stored = await storedSetup(await startMatch({ ...duelSetup(), rngSeed: chosen }));

    expect(stored?.rngSeed).toMatch(MATCH_RNG_SEED_PATTERN);
    expect(stored?.rngSeed).not.toBe(chosen);
  });

  it("gives two matches started from one setup their own luck", async () => {
    // The audit's probe: every match rolled the same tape, so the first attack
    // of each one rolled the highest good luck there is.
    const played = await Promise.all(
      [0, 1].map(async () => {
        const stub = await startMatch(duelSetup());
        return runInDurableObject(stub, (instance) => rolls(instance["loadGame"]()!));
      }),
    );

    expect(played[0]).not.toEqual(played[1]);
  });

  it("keeps a match rebuilt from its log rolling where it was, not from the start", () => {
    // The host rebuilds a match from its log after every eviction, which is
    // between most turns of a match played over days. A rebuild used to start
    // the luck over, so the next attack rolled what the first one had.
    const setup: MatchSetup = { ...duelSetup(), rngSeed: newMatchRngSeed() };
    const game = new WasmMatch(setup);
    const events = COLUMNS.map((x) => game.process_action(0, attackAt(game, x)).storedActionEvent);
    game.free();

    for (let played = 1; played < COLUMNS.length; played += 1) {
      const rebuilt = WasmMatch.reconstructFromEvents(setup, events.slice(0, played));
      const next = rebuilt.process_action(0, attackAt(rebuilt, COLUMNS[played]!));
      rebuilt.free();
      expect(next.storedActionEvent.random).toEqual(events[played]!.random);
    }
  });

  it("is given to a match stored without one, which keeps it and reads back as before", async () => {
    // Played on some key, and stored, as a match from before secrets was,
    // without one.
    const setup = unseededMatchSetup(duelSetup());
    const game = new WasmMatch({ ...setup, rngSeed: newMatchRngSeed() });
    const events = COLUMNS.map((x) => game.process_action(0, attackAt(game, x)).storedActionEvent);
    const board = game.playerGameState(1);
    game.free();

    const stub = stubFor("legacy");
    await runInDurableObject(stub, (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });

      const first = instance["readSetupEvent"]();
      expect(first?.rngSeed).toMatch(MATCH_RNG_SEED_PATTERN);
      expect(instance["readSetupEvent"]()?.rngSeed).toBe(first?.rngSeed);

      // The row keeps what it was written with, and gains the seed.
      const row = instance["db"]
        .select()
        .from(matchEventsTable)
        .where(eq(matchEventsTable.seq, 1))
        .get();
      expect(row?.payload).toEqual({ ...setup, rngSeed: first?.rngSeed });

      // The match it had played reads back as it was played.
      expect(instance["loadGame"]()!.playerGameState(1)).toEqual(board);
    });
  });

  it("is required by the engine, which plays no match on a key it was not given", () => {
    const setup = unseededMatchSetup(duelSetup());
    expect(() => new WasmMatch(setup)).toThrow(/rngSeed is required/);
    expect(() => WasmMatch.reconstructFromEvents(setup, [])).toThrow(/rngSeed is required/);
    expect(() => new WasmMatchReview(setup, [])).toThrow(/rngSeed is required/);
  });

  it("is in nothing a seat or a watcher is sent", () => {
    const rngSeed = newMatchRngSeed();
    const setup: MatchSetup = { ...duelSetup(), rngSeed };
    const game = new WasmMatch(setup);
    const sent: unknown[] = [game.playerGameState(0), game.playerGameState(1)];
    sent.push(game.spectatorGameState());
    const events = COLUMNS.map((x) => {
      const response = game.process_action(0, attackAt(game, x));
      sent.push(response);
      return response.storedActionEvent;
    });
    const review = new WasmMatchReview(setup, events);
    for (const slot of [0, 1, null]) {
      sent.push(review.outline(slot), review.seek(events.length, 0, slot));
    }
    game.free();
    review.free();

    const text = JSON.stringify(sent);
    expect(text.length).toBeGreaterThan(1000);
    expect(text).not.toContain(rngSeed);
    expect(text).not.toContain("rngSeed");
  });

  it("is taken out of a setup that leaves the server", () => {
    const setup: MatchSetup = { ...duelSetup(), rngSeed: newMatchRngSeed() };
    const unseeded = unseededMatchSetup(setup);

    expect(unseeded).not.toHaveProperty("rngSeed");
    expect({ ...unseeded, rngSeed: setup.rngSeed }).toEqual(setup);
  });
});
