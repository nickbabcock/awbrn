import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { closeHost, fogSetup, playFogTurn } from "../../test/match_host_fixture.ts";
import { actorFromRole } from "#/auth/actor.ts";
import { restartServerEngineAfterTrap, serverEngineGeneration } from "#/server_wasm.ts";
import { initSync, WasmMatch, type StoredActionEvent } from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import type { MatchDurableObject } from "./match_durable_object.ts";
import { MATCH_SOCKET_UNREADABLE, MATCH_SOCKET_VOIDED } from "./match_protocol.ts";
import { matchDurableObjectName } from "./match_service.ts";
import { matchReplayKey } from "./replay_archive.ts";
import { voidMatch } from "./matches.server.ts";
import type { MatchSetup } from "./schemas.ts";

/**
 * A trap raised by the engine itself: one of its exports is handed an address
 * far outside its memory, and the read there aborts it as a panic would.
 */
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

/**
 * A socket the host answers on, as one seat. It keeps what it is sent and how
 * it was closed, and what the host attaches to it, as a hibernating one does.
 */
function heldSocket(slotIndex: number, userId: string) {
  const sent: { type?: string }[] = [];
  const close = vi.fn();
  let attachment: unknown = { userId, slotIndex, openedAt: 1, reviewIndex: null, buildId: "dev" };
  const ws = {
    close,
    send: (text: string) => sent.push(JSON.parse(text)),
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value);
    },
  } as unknown as WebSocket;
  return { ws, sent, close };
}

/** Orange Star's turn, ended twice: the second is not its to end. */
function unreadableLog(): { setup: MatchSetup; events: StoredActionEvent[] } {
  const { setup, events } = playFogTurn(false);
  const broken = [events[0]!, events[0]!];
  expect(() => WasmMatch.reconstructFromEvents(setup, broken)).toThrow();
  return { setup, events: broken };
}

function seed(instance: MatchDurableObject, setup: MatchSetup, events: StoredActionEvent[]) {
  instance["appendEvent"]({ kind: "setup", payload: setup });
  for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
}

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** A match row being played, with the creator and map it names, and a moderator. */
async function insertActiveMatch(matchId: string): Promise<{ moderatorId: string }> {
  const now = new Date();
  const creatorId = `c-${matchId}`;
  const moderatorId = `m-${matchId}`;
  const mapId = `${matchId}0000`.slice(0, 12);
  const settings = JSON.stringify({
    fogEnabled: false,
    startingFunds: 0,
    hotseatEnabled: false,
    bannedCoIds: [],
    clock: { initialMs: 604_800_000, incrementMs: 172_800_000, maxBankMs: 604_800_000 },
  });
  const insertUser = (id: string) =>
    env.DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(id, id, `${id}@example.com`, seconds(now), seconds(now));
  await env.DB.batch([
    insertUser(creatorId),
    insertUser(moderatorId),
    env.DB.prepare(
      "INSERT INTO maps (id, name, author, currentRevision, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(mapId, "Fog strip", "test", seconds(now), seconds(now)),
    env.DB.prepare(`
      INSERT INTO map_revisions
        (mapId, revision, contentHash, width, height, playerCount, propertySignature, unitSignature, createdAt)
      VALUES (?, 1, 'hash', 16, 5, 2, 'p', 'u', ?)
    `).bind(mapId, seconds(now)),
    env.DB.prepare(`
      INSERT INTO matches
        (id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers, isPrivate, joinSlug, settings,
         createdAt, updatedAt, startedAt, activeSlotIndex, turnDeadlineAt)
      VALUES (?, 'Sand Island', 'active', ?, ?, 1, 2, 0, NULL, ?, ?, ?, ?, 0, ?)
    `).bind(
      matchId,
      creatorId,
      mapId,
      settings,
      seconds(now),
      seconds(now),
      seconds(now),
      seconds(now) + 86_400,
    ),
  ]);
  return { moderatorId };
}

startDurableObjectBeforeTests(env.MATCHES);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the engine after a trap", () => {
  it("is started over, and refuses what it handed out before", () => {
    const setup = fogSetup(false);
    const before = new WasmMatch(setup);
    const generation = serverEngineGeneration();

    // An error of the page's own is not a trap, and changes nothing.
    expect(restartServerEngineAfterTrap(new Error("not a trap"))).toBe(false);
    expect(serverEngineGeneration()).toBe(generation);
    expect(before.pendingAiSlot()).toBeUndefined();

    expect(restartServerEngineAfterTrap(engineTrap())).toBe(true);
    expect(serverEngineGeneration()).toBe(generation + 1);
    // So is running out of stack, which the host reports as a RangeError.
    expect(restartServerEngineAfterTrap(new RangeError("Maximum call stack size exceeded"))).toBe(
      true,
    );
    expect(serverEngineGeneration()).toBe(generation + 2);
    expect(() => before.pendingAiSlot()).toThrow(/stale/);
    const after = new WasmMatch(setup);
    expect(after.playerGameState(0).activePlayerSlot).toBe(0);
    after.free();
  });
});

describe("a match whose engine traps", () => {
  it("reads the match back from its log, and takes the next order", async () => {
    const setup = fogSetup(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, []);
        const seat = heldSocket(0, "user_os");
        const generation = serverEngineGeneration();
        // The order traps part-way, which leaves the match object unusable.
        vi.spyOn(WasmMatch.prototype, "process_action").mockImplementationOnce(function (
          this: WasmMatch,
        ) {
          this.free();
          throw engineTrap();
        });

        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        expect(seat.sent.map((message) => message.type)).toEqual(["error"]);
        expect(instance["readActionEvents"]()).toEqual([]);
        expect(serverEngineGeneration()).toBe(generation + 1);

        seat.sent.length = 0;
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        expect(seat.sent.map((message) => message.type)).not.toContain("error");
        expect(instance["readActionEvents"]()).toHaveLength(1);
        expect(instance["loadGame"]()!.playerGameState(1).activePlayerSlot).toBe(1);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("lets go of what it held when another match's trap starts the engine over", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const held = instance["loadGame"]()!;

        restartServerEngineAfterTrap(engineTrap());

        const seat = heldSocket(0, "user_os");
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        expect(seat.sent.map((message) => message.type)).not.toContain("error");
        expect(instance["readActionEvents"]()).toHaveLength(events.length + 1);
        expect(instance["loadGame"]()).not.toBe(held);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("reads a log that trapped once more, in a fresh engine", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        const reconstruct = vi
          .spyOn(WasmMatch, "reconstructFromEvents")
          .mockImplementationOnce(() => {
            throw engineTrap();
          });

        const game = instance["loadGame"]();
        expect(game).not.toBeNull();
        expect(reconstruct).toHaveBeenCalledTimes(2);
        expect(serverEngineGeneration()).toBe(generation + 1);
        // What it read is its to keep, not a handle the restart let go.
        expect(instance["loadGame"]()).toBe(game);
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a match whose log does not read back", () => {
  it("is closed to its pages, and read again once a settle rather than once a message", async () => {
    const { setup, events } = unreadableLog();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance, state) => {
      try {
        seed(instance, setup, events);
        const reconstruct = vi.spyOn(WasmMatch, "reconstructFromEvents");
        const close = vi.spyOn(WebSocket.prototype, "close");

        // A page that opens it is told why, with a code it stops on.
        const response = await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "user_os",
          setup,
        );
        expect(response.status).toBe(101);
        expect(close.mock.calls).toEqual([[MATCH_SOCKET_UNREADABLE, expect.any(String)]]);

        // A page that was already open is told the same, and an order is
        // answered without the log being read again.
        const seat = heldSocket(0, "user_os");
        for (let n = 0; n < 3; n += 1) {
          await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        }
        expect(seat.close.mock.calls).toEqual(
          Array.from({ length: 3 }, () => [MATCH_SOCKET_UNREADABLE, expect.any(String)]),
        );
        expect(seat.sent).toEqual([]);
        expect(reconstruct).toHaveBeenCalledOnce();
        expect(instance["readActionEvents"]()).toHaveLength(events.length);

        // Each settle reads it once more, on the backoff.
        await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
        expect(reconstruct).toHaveBeenCalledTimes(2);
        expect(await state.storage.get("settleFailures")).toBe(1);
        expect(await state.storage.getAlarm()).not.toBeNull();

        // Until it has failed often enough that the match stops waking itself.
        await state.storage.put("settleFailures", 7);
        await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
        expect(reconstruct).toHaveBeenCalledTimes(3);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("voiding a match being played", () => {
  it("stops it: no orders, no clock, no wake, and its pages are told", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { moderatorId } = await insertActiveMatch(matchId);
    const { setup: played, events } = playFogTurn(false);
    const setup = { ...played, matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    const seat = heldSocket(0, "user_os");

    await runInDurableObject(stub, async (instance, state) => {
      seed(instance, setup, events);
      await instance["armAlarm"](setup);
      expect(await state.storage.getAlarm()).not.toBeNull();
      vi.spyOn(state, "getWebSockets").mockReturnValue([seat.ws]);
    });

    const result = await voidMatch({
      matchId,
      publicReason: "Testing",
      reason: "a test of voiding",
      actor: actorFromRole(moderatorId, "admin"),
    });
    expect(result.ok).toBe(true);

    await runInDurableObject(stub, async (instance, state) => {
      try {
        expect(seat.close.mock.calls).toEqual([[MATCH_SOCKET_VOIDED, expect.any(String)]]);
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await state.storage.get("voided")).toBe(true);

        // An order is not taken, and a wake neither plays nor sets another.
        const late = heldSocket(0, "user_os");
        await instance.webSocketMessage(late.ws, JSON.stringify({ type: "endTurn" }));
        expect(late.close.mock.calls).toEqual([[MATCH_SOCKET_VOIDED, expect.any(String)]]);
        expect(instance["readActionEvents"]()).toHaveLength(events.length);
        await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        vi.restoreAllMocks();
        await closeHost(instance);
      }
    });

    // It has ended, and no longer counts as waiting on anybody.
    const row = await env.DB.prepare(
      "SELECT phase, activeSlotIndex, turnDeadlineAt, completedAt FROM matches WHERE id = ?",
    )
      .bind(matchId)
      .first<{
        phase: string;
        activeSlotIndex: number | null;
        turnDeadlineAt: number | null;
        completedAt: number | null;
      }>();
    expect(row).toMatchObject({ phase: "completed", activeSlotIndex: null, turnDeadlineAt: null });
    expect(row?.completedAt).not.toBeNull();
    // What was played is kept for its page to show.
    const archive = await env.CONTENT.get(matchReplayKey(matchId));
    expect(archive).not.toBeNull();
    expect((await archive!.json<{ actions: unknown[] }>()).actions).toHaveLength(events.length);
  });

  it("works on a match whose log does not read back", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { moderatorId } = await insertActiveMatch(matchId);
    const { setup: broken, events } = unreadableLog();
    const setup = { ...broken, matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    await runInDurableObject(stub, (instance) => {
      seed(instance, setup, events);
      expect(instance["loadGame"]()).toBeNull();
    });

    const result = await voidMatch({
      matchId,
      publicReason: "Testing",
      reason: "a test of voiding",
      actor: actorFromRole(moderatorId, "admin"),
    });
    expect(result.ok).toBe(true);
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.get("voided")).toBe(true);
      await closeHost(instance);
    });
  });
});
