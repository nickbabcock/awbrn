import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { closeHost, fogSetup, playFogTurn } from "../../test/match_host_fixture.ts";
import { insertMatchRow } from "../../test/match_row.ts";
import { socketSession } from "../../test/signed_in.ts";
import { actorFromRole } from "#/auth/actor.ts";
import { matches, seasons } from "#/db/global.ts";
import { MatchmakerDurableObject } from "#/matchmaking/matchmaker_durable_object.ts";
import { initSync, WasmMatch, type StoredActionEvent } from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import type { MatchDurableObject } from "./match_durable_object.ts";
import { MATCH_SOCKET_CRASHED, MATCH_SOCKET_VOIDED } from "./match_protocol.ts";
import { matchDurableObjectName } from "./match_service.ts";
import { matchReplayKey } from "./replay_archive.ts";
import { voidMatch } from "./matches.server.ts";
import type { MatchSetup } from "./schemas.ts";

const db = drizzle(env.DB);
const END_TURN = JSON.stringify({ type: "endTurn" });

interface MatchLog {
  setup: MatchSetup;
  events: StoredActionEvent[];
}

/** A real trap: an export reads an address far outside the engine's memory. */
function engineTrap(): WebAssembly.RuntimeError {
  const exports = initSync({ module: serverWasmModule }) as unknown as {
    wasmmatch_pendingAiSlot(pointer: number): number;
  };
  try {
    exports.wasmmatch_pendingAiSlot(0xffff_fff0);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) return error;
    throw error;
  }
  throw new Error("the engine read outside its memory and did not trap");
}

/** What the bindings throw on a match object that a crash left borrowed. */
function borrowedMatchError(): unknown {
  const game = new WasmMatch(fogSetup(false));
  let refused: unknown;
  // The engine reads `path` while the call holds the match.
  const command = {
    get path() {
      try {
        game.pendingAiSlot();
      } catch (error) {
        refused = error;
      }
      return undefined;
    },
  };
  expect(() => game.process_action(0, command as never)).toThrow();
  return refused;
}

/** A socket that records what the host sends it and how the host closes it. */
function heldSocket(slotIndex: number | null, userId = "user_os") {
  const sent: { type?: string }[] = [];
  const close = vi.fn();
  let attachment: unknown = {
    ...socketSession(),
    userId,
    slotIndex,
    openedAt: 1,
    reviewIndex: null,
    buildId: "dev",
  };
  const ws = {
    close,
    send: (text: string) => sent.push(JSON.parse(text)),
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value);
    },
  } as unknown as WebSocket;
  return { ws, sent, close, closedWith: () => close.mock.calls.map(([code]) => code) };
}

/** Orange Star's turn, ended twice: the second is not its to end. */
function unreadableLog(): MatchLog {
  const { setup, events } = playFogTurn(false);
  return { setup, events: [events[0]!, events[0]!] };
}

/** A new match whose host holds this log. */
async function hostMatch(log: MatchLog, changes: Partial<MatchSetup> = {}) {
  const matchId = `t${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const setup = { ...log.setup, ...changes, matchId };
  const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
  const run = <T>(
    test: (instance: MatchDurableObject, state: DurableObjectState) => T | Promise<T>,
  ) => runInDurableObject(stub, test);
  await run((instance) => {
    instance["appendEvent"]({ kind: "setup", payload: setup });
    for (const event of log.events) instance["appendEvent"]({ kind: "action", payload: event });
  });
  onTestFinished(() => run(closeHost));
  return { matchId, setup, events: log.events, run, evict: () => evictDurableObject(stub) };
}

function matchRow(matchId: string) {
  return db.select().from(matches).where(eq(matches.id, matchId)).get();
}

async function archivedActions(matchId: string): Promise<number | null> {
  const archive = await env.CONTENT.get(matchReplayKey(matchId));
  return archive && (await archive.json<{ actions: unknown[] }>()).actions.length;
}

startDurableObjectBeforeTests(env.MATCHES);

afterEach(() => {
  vi.restoreAllMocks();
});

it("lets a message nest 32 levels deep, and the engine see none deeper", async () => {
  const { run } = await hostMatch(playFogTurn(false));
  await run(async (instance) => {
    const processAction = vi.spyOn(WasmMatch.prototype, "process_action");
    const send = async (depth: number) => {
      const page = heldSocket(0);
      const arrays = `${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}`;
      await instance.webSocketMessage(page.ws, `{"type":"endTurn","j":${arrays}}`);
      return page.sent;
    };
    for (const depth of [33, 5_100]) {
      expect(await send(depth)).toEqual([{ type: "error", message: "invalid message" }]);
    }
    expect(processAction).not.toHaveBeenCalled();
    await send(32);
    expect(processAction).toHaveBeenCalledOnce();
  });
});

describe("a match the engine crashes on", () => {
  it.each([
    ["before the order is logged", "process_action", engineTrap, 0],
    ["after the order is logged", "pendingAiSlot", engineTrap, 1],
    ["on an earlier call", "process_action", borrowedMatchError, 0],
  ] as const)(
    "tells its pages, and plays on from the log: %s",
    async (_when, call, error, kept) => {
      const { run } = await hostMatch({ setup: fogSetup(false), events: [] });
      await run(async (instance, state) => {
        const pages = [heldSocket(0), heldSocket(null, "watcher")];
        vi.spyOn(state, "getWebSockets").mockReturnValue(pages.map((page) => page.ws));
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(WasmMatch.prototype, call).mockImplementationOnce(function (this: WasmMatch) {
          // The object is of no more use, as after a real crash.
          this.free();
          throw error();
        });

        await instance.webSocketMessage(pages[0]!.ws, END_TURN);
        for (const page of pages) expect(page.closedWith()).toEqual([MATCH_SOCKET_CRASHED]);
        expect(logged).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ event: "match.engine_crashed" }),
        );
        expect(instance["readActionEvents"]()).toHaveLength(kept);

        await instance.webSocketMessage(heldSocket(kept).ws, END_TURN);
        expect(instance["readActionEvents"]()).toHaveLength(kept + 1);
      });
    },
  );

  it.each([
    ["crashes as the page opens", playFogTurn(false)],
    ["cannot read the log", unreadableLog()],
  ])("opens and closes a new page's socket when the engine %s", async (_how, log) => {
    const { setup, run } = await hostMatch(log);
    await run(async (instance) => {
      vi.spyOn(WasmMatch.prototype, "playerGameState").mockImplementationOnce(() => {
        throw engineTrap();
      });
      const close = vi.spyOn(WebSocket.prototype, "close");
      const response = await instance["handleWebSocketUpgrade"](
        new Request("https://awbrn.test/ws"),
        "user_os",
        setup,
        socketSession(),
      );
      expect(response.status).toBe(101);
      expect(close.mock.calls).toEqual([[MATCH_SOCKET_CRASHED, expect.any(String)]]);
    });
  });
});

describe("voiding a match being played", () => {
  /** A match with its row, and a void of it by a moderator. */
  async function voidable(log: MatchLog = playFogTurn(false), changes: Partial<MatchSetup> = {}) {
    const match = await hostMatch(log, changes);
    await insertMatchRow(match.setup);
    const voidIt = () =>
      voidMatch({
        matchId: match.matchId,
        publicReason: "Testing",
        reason: "a test of voiding",
        actor: actorFromRole(match.setup.creatorUserId, "admin"),
      });
    return { ...match, voidIt };
  }

  it("stops it: no orders, no clock, no wake, and its pages are told", async () => {
    const { matchId, setup, events, run, evict, voidIt } = await voidable();
    const seat = heldSocket(0);
    await run(async (instance, state) => {
      await instance["armAlarm"](setup);
      expect(await state.storage.getAlarm()).not.toBeNull();
      vi.spyOn(state, "getWebSockets").mockReturnValue([seat.ws]);
    });

    expect(await voidIt()).toMatchObject({ ok: true });

    await run(async (_instance, state) => {
      expect(seat.closedWith()).toEqual([MATCH_SOCKET_VOIDED]);
      expect(await state.storage.getAlarm()).toBeNull();
    });

    await evict();
    await run(async (instance, state) => {
      const late = heldSocket(0);
      vi.spyOn(state, "getWebSockets").mockReturnValue([late.ws]);
      await instance.webSocketMessage(late.ws, END_TURN);
      expect(late.closedWith()).toEqual([MATCH_SOCKET_VOIDED]);
      expect(instance["readActionEvents"]()).toHaveLength(events.length);
      await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await matchRow(matchId)).toMatchObject({
      phase: "completed",
      activeSlotIndex: null,
      turnDeadlineAt: null,
      completedAt: expect.any(Date),
    });
    expect(await archivedActions(matchId)).toBe(events.length);
  });

  it("can be made again whole when its write fails after the match stopped", async () => {
    const { matchId, events, run, voidIt } = await voidable();
    await run((instance) => {
      vi.spyOn(instance["env"].CONTENT, "put").mockRejectedValueOnce(
        new Error("R2 is unavailable"),
      );
    });
    vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is unavailable"));

    await expect(voidIt()).rejects.toThrow();
    expect(await archivedActions(matchId)).toBeNull();

    expect(await voidIt()).toMatchObject({ ok: true });
    expect((await matchRow(matchId))?.phase).toBe("completed");
    expect(await archivedActions(matchId)).toBe(events.length);
  });

  it("wakes the pool's matchmaker once the ranked places are free, and holds if the wake fails", async () => {
    await db.insert(seasons).values({
      number: 1,
      startsAt: new Date(0),
      endsAt: new Date(Date.now() + 86_400_000),
    });
    const { matchId, voidIt } = await voidable(playFogTurn(false), { pool: "async", season: 1 });
    let phase: string | undefined;
    const kick = vi
      .spyOn(MatchmakerDurableObject.prototype, "kick")
      .mockImplementation(async () => {
        phase = (await matchRow(matchId))?.phase;
        throw new Error("the matchmaker is overloaded");
      });

    expect(await voidIt()).toMatchObject({ ok: true });
    expect(kick.mock.calls).toEqual([["async"]]);
    expect(phase).toBe("completed");
  });

  it("is not put back on a turn, nor announced, by a publish already under way", async () => {
    const { matchId, setup, run } = await voidable();
    await run(async (instance, state) => {
      const announce = vi
        .spyOn(instance as unknown as { announceTurnChange(): Promise<void> }, "announceTurnChange")
        .mockResolvedValue();
      const setRow = (values: Partial<typeof matches.$inferInsert>) =>
        db.update(matches).set(values).where(eq(matches.id, matchId));

      // The void's write landed first.
      await setRow({ phase: "completed", activeSlotIndex: null });
      await instance["publishTurnState"](setup);
      expect((await matchRow(matchId))?.activeSlotIndex).toBeNull();
      expect(announce).not.toHaveBeenCalled();

      // The object hears of the void while its own write is out.
      await setRow({ phase: "active" });
      const put = state.storage.put.bind(state.storage);
      vi.spyOn(state.storage, "put").mockImplementationOnce(async (key, value) => {
        instance["voided"] = true;
        return put(key as unknown as string, value);
      });
      await instance["publishTurnState"](setup);
      expect((await matchRow(matchId))?.activeSlotIndex).toBe(0);
      expect(announce).not.toHaveBeenCalled();
    });
  });

  it("works on a match whose log does not read back", async () => {
    const { run, voidIt } = await voidable(unreadableLog());
    const seat = heldSocket(0);
    await run((instance, state) => {
      expect(instance["loadGame"]()).toBeNull();
      vi.spyOn(state, "getWebSockets").mockReturnValue([seat.ws]);
    });
    expect((await voidIt()).ok).toBe(true);
    expect(seat.closedWith()).toEqual([MATCH_SOCKET_VOIDED]);
  });
});

it("publishes a new match's opening turn while its row is still starting", async () => {
  const setup = { ...fogSetup(false), matchId: "openingturn01" };
  await insertMatchRow(setup, "starting");
  const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(setup.matchId)));
  expect((await stub.initializeMatch(setup)).ok).toBe(true);
  await runInDurableObject(stub, async (instance) => {
    await instance["publishing"];
    await closeHost(instance);
  });
  expect(await matchRow(setup.matchId)).toMatchObject({
    activeSlotIndex: 0,
    turnDeadlineAt: expect.any(Date),
  });
});
