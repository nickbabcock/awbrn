import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import map162795 from "../../../assets/maps/162795.json";
import { getAuth } from "#/auth/auth.server.ts";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { awbrnMapDocumentSchema } from "#/maps/map_document.ts";
import { importAwbwMapDocument, WasmMatch } from "#/wasm/awbrn_server.js";
import type { StoredActionEvent } from "#/wasm/awbrn_server.js";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { fogSetup, socket, TEST_RNG_SEED } from "../../test/match_host_fixture.ts";
import { insertMatchRow } from "../../test/match_row.ts";
import { MatchDurableObject } from "./match_durable_object.ts";
import type { PlayerCommand } from "./match_protocol.ts";
import { defaultMatchClock, type MatchSetup } from "./schemas.ts";

const DAY_MS = 24 * 60 * 60_000;

/** A five-seat free-for-all with the server in every seat but `personSlot`. */
function tableSetup(personSlot: number, person = "user_1"): MatchSetup {
  const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(map162795));
  return {
    matchId: "aialarms00001",
    mapId: "000000162795",
    revision: 1,
    map: awbrnMapDocumentSchema.parse(document),
    players: [0, 1, 2, 3, 4].map((slot) => ({
      userId: slot === personSlot ? person : null,
      aiProfileId: slot === personSlot ? null : "ai-easy-v2",
      factionId: slot + 1,
      team: null,
      startingFunds: 10_000,
      coId: 1,
    })),
    fogEnabled: false,
    startingFunds: 10_000,
    clock: defaultMatchClock,
    creatorUserId: person,
    rngSeed: TEST_RNG_SEED,
  };
}

/** The turns the server's seats play back to back, up to a person's. */
function turnsInARow(game: WasmMatch): StoredActionEvent[][] {
  const turns: StoredActionEvent[][] = [];
  for (let slot = game.pendingAiSlot(); slot !== undefined; slot = game.pendingAiSlot()) {
    turns.push(game.runAiTurn(slot).actions.map((action) => action.storedActionEvent));
  }
  return turns;
}

/** What the log takes once the person in seat 0 ends the first turn. */
function turnsAfterPerson(setup: MatchSetup): StoredActionEvent[][] {
  const game = new WasmMatch(setup);
  const command = game.process_action(0, { type: "endTurn" }).storedActionEvent;
  return [[command], ...turnsInARow(game)];
}

type Host = ReturnType<typeof env.MATCHES.get>;

/** Start a match as its creator's call does, but with the setup's own seed. */
async function start(setup: MatchSetup): Promise<Host> {
  const { rngSeed, ...created } = setup;
  const host = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
  await runInDurableObject(host, async (instance) => {
    vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((bytes) => {
      (bytes as Uint8Array).set(rngSeed.match(/../g)!.map((byte) => Number.parseInt(byte, 16)));
      return bytes;
    });
    expect(await instance.initializeMatch(created)).toMatchObject({ ok: true });
  });
  return host;
}

/** The only socket open on the match, for the person in `slot`. */
async function watch(host: Host, slot: number) {
  const { ws, sent } = socket(slot, "user_1");
  await runInDurableObject(host, (instance) => {
    vi.spyOn(instance["ctx"], "getWebSockets").mockReturnValue([ws]);
  });
  return {
    sent: sent as { type: string; activePlayerSlot?: number }[],
    send: (command: PlayerCommand) =>
      runInDurableObject(host, (instance) =>
        instance.webSocketMessage(ws, JSON.stringify(command)),
      ),
  };
}

async function wake(host: Host): Promise<void> {
  expect(await runDurableObjectAlarm(host)).toBe(true);
}

/** A settle that no alarm asked for, such as a connecting page's. */
function settle(host: Host, setup: MatchSetup): Promise<void> {
  return runInDurableObject(host, (instance) =>
    instance["settle"](setup, { fromAlarm: false, retryCount: 0 }),
  );
}

function read(host: Host) {
  return runInDurableObject(host, async (instance, state) => ({
    events: instance["readActionEvents"](),
    owed: instance["loadGame"]()!.pendingAiSlot(),
    attempts: await state.storage.get("aiTurnAttempts"),
    failures: await state.storage.get("settleFailures"),
    wakeAt: await state.storage.getAlarm(),
  }));
}

function failNextTurn() {
  return vi.spyOn(WasmMatch.prototype, "runAiTurn").mockImplementationOnce(() => {
    throw new WebAssembly.RuntimeError("unreachable");
  });
}

startDurableObjectBeforeTests(env.MATCHES);

describe("the server's seats", () => {
  beforeEach(() => {
    // A year ahead, so no alarm comes due on its own and the test runs each wake.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 365 * DAY_MS });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("play after a person's command one wake at a time, each sent on as it plays", async () => {
    const setup = tableSetup(0);
    const turns = turnsAfterPerson(setup);
    const host = await start(setup);
    const { sent, send } = await watch(host, 0);

    await send({ type: "endTurn" });
    expect(await read(host)).toMatchObject({ events: turns[0], owed: 1, wakeAt: Date.now() });

    for (const slot of [1, 2, 3, 4]) {
      sent.length = 0;
      await wake(host);
      const { events, wakeAt } = await read(host);
      expect(events).toEqual(turns.slice(0, slot + 1).flat());
      const updates = sent.filter((message) => message.type === "playerUpdate");
      expect(updates).toHaveLength(turns[slot].length);
      expect(updates.at(-1)?.activePlayerSlot).toBe((slot + 1) % 5);
      expect(sent.at(-1)?.type).toBe("clock");
      if (slot < 4) expect(wakeAt).toBe(Date.now());
      else expect(wakeAt).toBeGreaterThan(Date.now() + DAY_MS);
    }
  });

  it("keep the turns before one that fails, and try that one again", async () => {
    const setup = tableSetup(0);
    const turns = turnsAfterPerson(setup);
    const host = await start(setup);
    const { sent, send } = await watch(host, 0);
    await send({ type: "endTurn" });
    await wake(host);

    failNextTurn();
    await wake(host);
    expect(await read(host)).toMatchObject({
      events: turns.slice(0, 2).flat(),
      owed: 2,
      attempts: { slot: 2, attempts: 1 },
      wakeAt: Date.now() + 2_000,
    });
    expect(sent.some((message) => message.type === "error")).toBe(false);

    await wake(host);
    expect(await read(host)).toMatchObject({
      events: turns.slice(0, 3).flat(),
      attempts: undefined,
      wakeAt: Date.now(),
    });
  });

  it("play each owed turn once, whatever else settles the match or wakes it", async () => {
    const setup = tableSetup(3);
    const turns = turnsInARow(new WasmMatch(setup));
    const host = await start(setup);
    const runAiTurn = vi.spyOn(WasmMatch.prototype, "runAiTurn");
    const alarm = () => runInDurableObject(host, (instance) => instance.alarm());

    await Promise.all([alarm(), settle(host, setup)]);
    expect(runAiTurn.mock.calls).toEqual([[0]]);
    await Promise.all([alarm(), alarm()]);
    await Promise.all([alarm(), settle(host, setup)]);
    expect(runAiTurn.mock.calls).toEqual([[0], [1], [2]]);
    expect((await read(host)).events).toEqual(turns.flat());
  });

  it("finish logging a turn the engine has played before a void can run", async () => {
    const setup = tableSetup(2);
    const [turn] = turnsInARow(new WasmMatch(setup));
    const host = await start(setup);
    // Polled, because a promise settled here would resume the object outside its own context.
    let isHeld = true;
    const tick = scheduler.wait.bind(scheduler);
    const wait = vi.spyOn(scheduler, "wait").mockImplementation(async () => {
      while (isHeld) await tick(1);
    });
    let logged: StoredActionEvent[] | undefined;
    vi.spyOn(MatchDurableObject.prototype, "stopVoided").mockImplementation(async function (
      this: MatchDurableObject,
    ) {
      logged = this["readActionEvents"]();
    });

    const woken = wake(host);
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    const voided = host.stopVoided();
    // A trip to another match gives a void that is not held back time to run.
    await start(setup);
    isHeld = false;
    await Promise.all([woken, voided]);
    expect(logged).toEqual(turn);
  });

  it("open a match on a wake, and play on after the object is evicted", async () => {
    const setup = tableSetup(2);
    const turns = turnsInARow(new WasmMatch(setup));
    const host = await start(setup);
    expect(await read(host)).toMatchObject({ events: [], owed: 0, wakeAt: Date.now() });

    await wake(host);
    await evictDurableObject(host);
    await wake(host);
    expect(await read(host)).toMatchObject({ events: turns.flat(), owed: undefined });
  });

  it("still owe their turns after their version is retired", async () => {
    const setup = tableSetup(1);
    setup.players[0]!.aiProfileId = "ai-hard-v2";
    const host = await start(setup);
    await evictDurableObject(host);
    expect((await read(host)).owed).toBe(0);
  });

  it("are not held back by a publish that fails, which the person's turn retries", async () => {
    const setup = tableSetup(2);
    await insertMatchRow(setup);
    const host = await start(setup);
    const publish = await runInDurableObject(host, (instance) =>
      vi
        .spyOn(instance as unknown as { publishTurnState(): Promise<void> }, "publishTurnState")
        .mockRejectedValue(new Error("the global database is down")),
    );

    await wake(host);
    expect(publish).toHaveBeenCalled();
    expect(await read(host)).toMatchObject({ owed: 1, failures: undefined, wakeAt: Date.now() });

    await wake(host);
    expect(await read(host)).toMatchObject({
      owed: undefined,
      failures: 1,
      wakeAt: Date.now() + 2_000,
    });

    publish.mockRestore();
    await wake(host);
    expect((await read(host)).failures).toBeUndefined();
    expect(
      await env.DB.prepare("SELECT activeSlotIndex FROM matches WHERE id = ?")
        .bind(setup.matchId)
        .first("activeSlotIndex"),
    ).toBe(2);
  });

  it("are left to the alarm when a person connects", async () => {
    const { headers, response: account } = await getAuth().api.signUpEmail({
      body: { email: "alarms@example.com", name: "Alarm Fan", password: "correct-horse-battery" },
      returnHeaders: true,
    });
    const cookie = headers.getSetCookie().map((line) => line.split(";")[0]);
    const host = await start(tableSetup(2, account.user.id));
    // As if the platform gave up on the opening seat's wake.
    await runInDurableObject(host, (_instance, state) => state.storage.deleteAlarm());

    const response = await host.fetch("https://example.com/", {
      headers: { Upgrade: "websocket", cookie: cookie.join("; ") },
    });
    expect(response.status).toBe(101);
    response.webSocket!.accept();

    // `vi.waitFor` moves the faked clock on, so the wake is due by now, not at now.
    await vi.waitFor(async () => {
      const { wakeAt } = await read(host);
      expect(wakeAt).not.toBeNull();
      expect(wakeAt).toBeLessThanOrEqual(Date.now());
    });
    expect((await read(host)).events).toEqual([]);
    response.webSocket!.close();
  });

  it("end a match on a turn of their own, and the result is written once", async () => {
    const strip = fogSetup(false);
    const setup: MatchSetup = {
      ...strip,
      players: [
        { ...strip.players[0]!, userId: null, aiProfileId: "ai-easy-v2" },
        strip.players[1]!,
      ],
      creatorUserId: "user_bm",
    };
    await insertMatchRow(setup);
    const host = await start(setup);
    const { sent } = await watch(host, 1);
    vi.spyOn(WasmMatch.prototype, "runAiTurn").mockImplementationOnce(function (
      this: WasmMatch,
      slot: number,
    ) {
      return { actions: [this.process_action(slot, { type: "resign" })] };
    });

    await wake(host);
    expect((await read(host)).wakeAt).toBeNull();
    await runInDurableObject(host, (instance) => instance.alarm());

    expect(sent.filter((message) => message.type === "matchOver")).toHaveLength(1);
    const { results } = await env.DB.prepare(
      "SELECT slotIndex, outcome, phase FROM match_results JOIN matches ON matches.id = matchId WHERE matchId = ? ORDER BY slotIndex",
    )
      .bind(setup.matchId)
      .all();
    expect(results).toEqual([
      { slotIndex: 0, outcome: "loss", phase: "completed" },
      { slotIndex: 1, outcome: "win", phase: "completed" },
    ]);
  });

  it("stay on a failing seat's backoff whatever else the match hears meanwhile", async () => {
    const setup = tableSetup(0);
    const host = await start(setup);
    const { send } = await watch(host, 0);
    await send({ type: "endTurn" });
    failNextTurn();
    await wake(host);
    const { wakeAt } = await read(host);
    expect(wakeAt).toBe(Date.now() + 2_000);

    vi.setSystemTime(Date.now() + 700);
    await settle(host, setup);
    expect((await read(host)).wakeAt).toBe(wakeAt);

    vi.setSystemTime(Date.now() + 700);
    await send({ type: "resign" });
    const after = await read(host);
    expect(after.events.at(-1)).toMatchObject({ player: 0, command: { type: "resign" } });
    expect(after).toMatchObject({ owed: 1, wakeAt });
  });

  it("keep their retry time when the engine crashes on something else", async () => {
    const setup = tableSetup(0);
    const host = await start(setup);
    const { send } = await watch(host, 0);
    await send({ type: "endTurn" });
    for (const wait of [2_000, 4_000]) {
      failNextTurn();
      await wake(host);
      expect((await read(host)).wakeAt).toBe(Date.now() + wait);
      // A settle that no alarm asked for forgets the failures before it.
      await settle(host, setup);
    }

    const { wakeAt } = await read(host);
    vi.spyOn(WasmMatch.prototype, "process_action").mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError("unreachable");
    });
    await send({ type: "resign" });
    expect((await read(host)).wakeAt).toBe(wakeAt);
  });

  it("lose a turn at its deadline, not at a retry that comes after it", async () => {
    const setup = tableSetup(1);
    const host = await start(setup);
    const { deadlineAt } = (await runInDurableObject(host, (instance) =>
      instance["clockState"](setup, instance["loadGame"]()!),
    ))!;

    vi.setSystemTime(deadlineAt - 1_000);
    failNextTurn();
    await wake(host);
    expect(await read(host)).toMatchObject({ owed: 0, wakeAt: deadlineAt });

    // A deadline that cannot be enforced does not wake the match in a loop.
    vi.setSystemTime(deadlineAt);
    vi.spyOn(WasmMatch.prototype, "timeOut").mockImplementationOnce(() => {
      throw new Error("the seat cannot be timed out");
    });
    vi.spyOn(WasmMatch.prototype, "runAiTurn").mockImplementationOnce(() => {
      throw new Error("the turn failed");
    });
    await wake(host);
    expect(await read(host)).toMatchObject({ owed: 0, wakeAt: deadlineAt + 4_000 });

    await wake(host);
    expect(await read(host)).toMatchObject({
      events: [{ player: 0, command: { type: "timeout" } }],
      owed: undefined,
    });
  });

  it("are asked for at once while something else a settle does keeps failing", async () => {
    const host = await start(tableSetup(2));
    await runInDurableObject(host, (instance) => {
      vi.spyOn(
        instance as unknown as { enforceClock(): number[] },
        "enforceClock",
      ).mockImplementation(() => {
        throw new Error("the clock cannot be read");
      });
    });

    await wake(host);
    expect(await read(host)).toMatchObject({ owed: 1, failures: 1, wakeAt: Date.now() });
  });

  it("do not hand a failing seat's backoff on to the next seat", async () => {
    const host = await start(tableSetup(1));
    const { send } = await watch(host, 1);
    failNextTurn();
    await wake(host);
    expect(await read(host)).toMatchObject({ attempts: { slot: 0, attempts: 1 } });

    // Past the failing seat's deadline, so the person's command times it out.
    vi.setSystemTime(Date.now() + 8 * DAY_MS);
    await send({ type: "endTurn" });
    const { events, owed, wakeAt } = await read(host);
    expect(events).toMatchObject([
      { player: 0, command: { type: "timeout" } },
      { player: 1, command: { type: "endTurn" } },
    ]);
    expect(owed).toBe(2);
    expect(wakeAt).toBe(Date.now());
  });

  it("charge each seat only its own thinking", async () => {
    const clock = { initialMs: DAY_MS, incrementMs: 0, maxBankMs: DAY_MS };
    const setup = { ...tableSetup(2), clock };
    const thinkingMs = [10 * 60_000, 20 * 60_000];
    // In production `Date` is frozen while code runs, and catches up with `wall`
    // at wakes and timers. Whole seconds, as the log stores.
    const opened = Math.ceil(Date.now() / 1000) * 1000;
    let wall = opened;
    vi.setSystemTime(wall);
    const { runAiTurn } = WasmMatch.prototype;
    vi.spyOn(WasmMatch.prototype, "runAiTurn").mockImplementation(function (
      this: WasmMatch,
      slot: number,
    ) {
      wall += thinkingMs[slot];
      return runAiTurn.call(this, slot);
    });
    vi.spyOn(scheduler, "wait").mockImplementation(async () => {
      vi.setSystemTime(wall);
    });

    const host = await start(setup);
    await wake(host);
    await wake(host);

    const state = await runInDurableObject(host, (instance) =>
      instance["clockState"](setup, instance["loadGame"]()!),
    );
    expect(state).toMatchObject({
      activeSlot: 2,
      turnStartedAt: opened + thinkingMs[0] + thinkingMs[1],
      banksMs: { 0: DAY_MS - thinkingMs[0], 1: DAY_MS - thinkingMs[1] },
    });
  });
});
