import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { makeSignature } from "better-auth/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { closeHost, fogSetup, playFogTurn } from "../../test/match_host_fixture.ts";
import { actorFromRole } from "#/auth/actor.ts";
import { getAuth } from "#/auth/auth.server.ts";
import { restartServerEngineAfterTrap, serverEngineGeneration } from "#/server_wasm.ts";
import {
  initSync,
  WasmMatch,
  WasmMatchReview,
  type StoredActionEvent,
} from "#/wasm/awbrn_server.js";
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
function heldSocket(slotIndex: number | null, userId: string) {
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

/** An order with a field of arrays nested `depth` deep, as a page could send it. */
function nestedArrays(depth: number): string {
  return `{"type":"endTurn","j":${"[".repeat(depth)}${"]".repeat(depth)}}`;
}

/** An order with a field of objects nested `depth` deep. */
function nestedObjects(depth: number): string {
  return `{"type":"endTurn","j":${'{"":'.repeat(depth)}0${"}".repeat(depth)}}`;
}

/** A signed-in user, as the session cookie a browser sends. */
async function signedIn(): Promise<string> {
  const auth = await getAuth().$context;
  const user = await auth.internalAdapter.createUser(
    { email: `trap-${crypto.randomUUID()}@example.com`, name: "Trap" },
    { method: "test" },
  );
  const { token } = await auth.internalAdapter.createSession(user.id);
  return `${auth.authCookies.sessionToken.name}=${token}.${await makeSignature(token, auth.secret)}`;
}

function seed(instance: MatchDurableObject, setup: MatchSetup, events: StoredActionEvent[]) {
  instance["appendEvent"]({ kind: "setup", payload: setup });
  for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
}

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/**
 * A match row being played, with the creator and map it names, and a
 * moderator. One still starting is on no turn yet.
 */
async function insertActiveMatch(
  matchId: string,
  phase: "active" | "starting" = "active",
): Promise<{ moderatorId: string }> {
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
      VALUES (?, 'Sand Island', ?, ?, ?, 1, 2, 0, NULL, ?, ?, ?, ?, ?, ?)
    `).bind(
      matchId,
      phase,
      creatorId,
      mapId,
      settings,
      seconds(now),
      seconds(now),
      ...(phase === "active" ? [seconds(now), 0, seconds(now) + 86_400] : [null, null, null]),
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

    const trap = engineTrap();
    expect(restartServerEngineAfterTrap(trap)).toBe(true);
    expect(serverEngineGeneration()).toBe(generation + 1);
    // Caught again further out, the same trap does not start it over twice.
    expect(restartServerEngineAfterTrap(trap)).toBe(true);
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

describe("an order nested deeply enough", () => {
  it("traps the engine itself, out of turn as well as on it", () => {
    const setup = fogSetup(false);
    for (const text of [nestedArrays(20_000), nestedObjects(20_000)]) {
      const game = new WasmMatch(setup);
      let caught: unknown = null;
      try {
        game.process_action(1, JSON.parse(text));
      } catch (error) {
        caught = error;
      }
      expect(restartServerEngineAfterTrap(caught)).toBe(true);
    }
  });

  it("is refused by the match before the engine sees it", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        const processAction = vi.spyOn(WasmMatch.prototype, "process_action");
        const seat = heldSocket(0, "user_os");
        const watcher = heldSocket(null, "watcher");
        const question = `{"type":"reviewOutline","j":${"[".repeat(5_100)}${"]".repeat(5_100)}}`;

        for (const [ws, text] of [
          [seat, nestedArrays(5_100)],
          [seat, nestedObjects(4_100)],
          [watcher, question],
        ] as const) {
          await instance.webSocketMessage(ws.ws, text);
        }

        for (const ws of [seat, watcher]) {
          expect(ws.sent).toEqual(
            Array.from({ length: ws === seat ? 2 : 1 }, () => ({
              type: "error",
              message: "invalid message",
            })),
          );
        }
        expect(processAction).not.toHaveBeenCalled();
        expect(serverEngineGeneration()).toBe(generation);
        expect(instance["readActionEvents"]()).toHaveLength(events.length);

        // The seat's next order is taken as ever.
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        expect(instance["readActionEvents"]()).toHaveLength(events.length + 1);
      } finally {
        await closeHost(instance);
      }
    });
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

  it("starts the engine over for a trap no catch of its own took", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        vi.spyOn(
          instance as unknown as { handleReviewRequest(): unknown },
          "handleReviewRequest",
        ).mockImplementationOnce(() => {
          throw engineTrap();
        });
        const watcher = heldSocket(null, "watcher");
        await expect(
          instance.webSocketMessage(watcher.ws, JSON.stringify({ type: "reviewOutline" })),
        ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
        expect(serverEngineGeneration()).toBe(generation + 1);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("starts the engine over for a trap in letting go of a review, or in a void", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        expect(instance["loadReview"](setup)).not.toBeNull();
        vi.spyOn(WasmMatchReview.prototype, "free").mockImplementationOnce(() => {
          throw engineTrap();
        });
        instance["dropReview"]();
        expect(serverEngineGeneration()).toBe(generation + 1);

        vi.spyOn(
          instance as unknown as { stopForVoid(): unknown },
          "stopForVoid",
        ).mockImplementationOnce(() => {
          throw engineTrap();
        });
        await expect(instance.stopVoided()).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
        expect(serverEngineGeneration()).toBe(generation + 2);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("answers a watcher's question whose first reading of the match traps", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        vi.spyOn(WasmMatch.prototype, "showsWatchers").mockImplementationOnce(() => {
          throw engineTrap();
        });
        const watcher = heldSocket(null, "watcher");
        await instance.webSocketMessage(watcher.ws, JSON.stringify({ type: "reviewOutline" }));
        expect(watcher.sent).toEqual([
          {
            type: "reviewFailed",
            request: "reviewOutline",
            reason: "failed",
            detail: "the match could not be read",
          },
        ]);
        expect(serverEngineGeneration()).toBe(generation + 1);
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

  it("is archived when voided, though the first reading for the archive traps", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { setup: played, events } = playFogTurn(false);
    const setup = { ...played, matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        const generation = serverEngineGeneration();
        vi.spyOn(WasmMatch, "reconstructFromEvents").mockImplementationOnce(() => {
          throw engineTrap();
        });
        await instance.stopVoided();
        expect(serverEngineGeneration()).toBe(generation + 1);
      } finally {
        await closeHost(instance);
      }
    });
    expect(await env.CONTENT.get(matchReplayKey(matchId))).not.toBeNull();
  });
});

describe("a match whose log does not read back", () => {
  it("is closed to its pages, and read again by an alarm, or once a minute otherwise", async () => {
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

        // A settle no alarm asked for does not read it again, nor does
        // anything else for a minute; after that, one reading.
        await instance["settle"](setup, { fromAlarm: false, retryCount: 0 });
        expect(reconstruct).toHaveBeenCalledOnce();
        const later = Date.now() + 61_000;
        const now = vi.spyOn(Date, "now").mockReturnValue(later);
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        expect(reconstruct).toHaveBeenCalledTimes(2);
        now.mockRestore();
        await state.storage.delete("settleFailures");

        // Each alarm reads it once more, on the backoff.
        await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
        expect(reconstruct).toHaveBeenCalledTimes(3);
        expect(await state.storage.get("settleFailures")).toBe(1);
        expect(await state.storage.getAlarm()).not.toBeNull();

        // Until it has failed often enough that the match stops waking itself.
        await state.storage.put("settleFailures", 7);
        await instance["settle"](setup, { fromAlarm: true, retryCount: 0 });
        expect(reconstruct).toHaveBeenCalledTimes(4);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a match whose log does not read back, opened again", () => {
  it("is answered without a settle, which would read the log again", async () => {
    const { setup, events } = unreadableLog();
    const cookie = await signedIn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        instance["mayWatch"] = async () => true;
        const reconstruct = vi.spyOn(WasmMatch, "reconstructFromEvents");
        const settle = vi.spyOn(instance as unknown as { settle(): Promise<void> }, "settle");
        const open = () =>
          instance.fetch(
            new Request("https://awbrn.test/ws", {
              headers: { Upgrade: "websocket", Cookie: cookie },
            }),
          );

        for (let n = 0; n < 3; n += 1) expect((await open()).status).toBe(101);
        expect(reconstruct).toHaveBeenCalledOnce();
        expect(settle).not.toHaveBeenCalled();
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a match whose storage fails to answer", () => {
  it("is not closed for it, and reads its log the next time", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        seed(instance, setup, events);
        vi.spyOn(
          instance as unknown as { readActionEvents(): unknown },
          "readActionEvents",
        ).mockImplementationOnce(() => {
          throw new Error("storage is overloaded");
        });

        expect(instance["loadGame"]()).toBeNull();
        expect(instance["shut"]()).toBeNull();
        expect(instance["loadGame"]()).not.toBeNull();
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

  it("can be made again whole when its write fails after the match stopped", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { moderatorId } = await insertActiveMatch(matchId);
    const { setup: played, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    await runInDurableObject(stub, (instance) => {
      seed(instance, { ...played, matchId }, events);
      // The first try's archive fails to store as well.
      vi.spyOn(instance["env"].CONTENT, "put").mockRejectedValueOnce(
        new Error("R2 is unavailable"),
      );
    });
    const input = {
      matchId,
      publicReason: "Testing",
      reason: "a test of voiding",
      actor: actorFromRole(moderatorId, "admin"),
    };

    vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is unavailable"));
    const failed = await voidMatch(input);
    expect(failed).toMatchObject({ ok: false, error: { code: "matchVoidUnwritten" } });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get("voided")).toBe(true);
    });
    expect(await env.CONTENT.get(matchReplayKey(matchId))).toBeNull();

    expect(await voidMatch(input)).toMatchObject({ ok: true, value: { alreadyVoided: false } });
    const row = await env.DB.prepare("SELECT phase FROM matches WHERE id = ?")
      .bind(matchId)
      .first<{ phase: string }>();
    expect(row?.phase).toBe("completed");
    const archive = await env.CONTENT.get(matchReplayKey(matchId));
    expect(archive).not.toBeNull();
    expect((await archive!.json<{ actions: unknown[] }>()).actions).toHaveLength(events.length);

    // A try whose answer was lost after its write landed is told the void holds.
    expect(await voidMatch(input)).toMatchObject({ ok: true, value: { alreadyVoided: true } });
    await runInDurableObject(stub, (instance) => closeHost(instance));
  });

  it("answers a second void that raced the first with the void in place", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { moderatorId } = await insertActiveMatch(matchId);
    const { setup: played, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    await runInDurableObject(stub, (instance) => {
      seed(instance, { ...played, matchId }, events);
    });
    // The other void writes between this one's read and its write.
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await batch(statements);
      return batch(statements);
    });
    const result = await voidMatch({
      matchId,
      publicReason: "Testing",
      reason: "a test of voiding",
      actor: actorFromRole(moderatorId, "admin"),
    });
    expect(result).toMatchObject({ ok: true, value: { alreadyVoided: true } });
    await runInDurableObject(stub, (instance) => closeHost(instance));
  });

  it("is not put back on a turn, nor announced, by a publish already under way", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await insertActiveMatch(matchId);
    const setup = { ...fogSetup(false), matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    const turnOf = async () =>
      (
        await env.DB.prepare("SELECT activeSlotIndex FROM matches WHERE id = ?")
          .bind(matchId)
          .first<{ activeSlotIndex: number | null }>()
      )?.activeSlotIndex;
    await runInDurableObject(stub, async (instance, state) => {
      try {
        seed(instance, setup, []);
        const announce = vi
          .spyOn(
            instance as unknown as { announceTurnChange(): Promise<void> },
            "announceTurnChange",
          )
          .mockResolvedValue();

        // The void's write has landed: the row is no longer on a turn.
        await env.DB.prepare(
          "UPDATE matches SET phase = 'completed', activeSlotIndex = NULL WHERE id = ?",
        )
          .bind(matchId)
          .run();
        await instance["publishTurnState"](setup);
        expect(await turnOf()).toBeNull();
        expect(announce).not.toHaveBeenCalled();

        // The object hears of the void while its write is out.
        await env.DB.prepare("UPDATE matches SET phase = 'active' WHERE id = ?")
          .bind(matchId)
          .run();
        await state.storage.delete("turnPublished");
        announce.mockClear();
        const put = state.storage.put.bind(state.storage);
        vi.spyOn(state.storage, "put").mockImplementationOnce(async (key, value) => {
          instance["voided"] = true;
          return put(key as unknown as string, value);
        });
        await instance["publishTurnState"](setup);
        expect(announce).not.toHaveBeenCalled();
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("works on a match whose log does not read back", async () => {
    const matchId = `v${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const { moderatorId } = await insertActiveMatch(matchId);
    const { setup: broken, events } = unreadableLog();
    const setup = { ...broken, matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    const seat = heldSocket(0, "user_os");
    await runInDurableObject(stub, (instance, state) => {
      seed(instance, setup, events);
      expect(instance["loadGame"]()).toBeNull();
      // Long enough ago that the match would read its log again.
      instance["unreadableAt"] = Date.now() - 120_000;
      vi.spyOn(state, "getWebSockets").mockReturnValue([seat.ws]);
    });
    const replay = vi.spyOn(WasmMatch, "reconstructFromEvents");

    const result = await voidMatch({
      matchId,
      publicReason: "Testing",
      reason: "a test of voiding",
      actor: actorFromRole(moderatorId, "admin"),
    });
    expect(result.ok).toBe(true);
    // Its pages are told it was voided, not that it cannot be loaded, and the
    // log known not to read back is not read again to say so.
    expect(seat.close.mock.calls).toEqual([[MATCH_SOCKET_VOIDED, expect.any(String)]]);
    expect(replay).not.toHaveBeenCalled();
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.get("voided")).toBe(true);
      vi.restoreAllMocks();
      await closeHost(instance);
    });
    // No archive the page could not replay: it says none was stored.
    expect(await env.CONTENT.get(matchReplayKey(matchId))).toBeNull();
  });
});

describe("a new match's opening turn", () => {
  it("is published while the match is still marked as starting", async () => {
    const matchId = `s${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await insertActiveMatch(matchId, "starting");
    const setup = { ...fogSetup(false), matchId };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));
    expect((await stub.initializeMatch(setup)).ok).toBe(true);
    // As the worker does, once the match has opened.
    await env.DB.prepare("UPDATE matches SET phase = 'active' WHERE id = ? AND phase = 'starting'")
      .bind(matchId)
      .run();
    await runInDurableObject(stub, async (instance) => {
      await instance["publishing"];
      await closeHost(instance);
    });
    const row = await env.DB.prepare(
      "SELECT phase, activeSlotIndex, turnDeadlineAt FROM matches WHERE id = ?",
    )
      .bind(matchId)
      .first<{ phase: string; activeSlotIndex: number | null; turnDeadlineAt: number | null }>();
    expect(row).toMatchObject({ phase: "active", activeSlotIndex: 0 });
    expect(row?.turnDeadlineAt).not.toBeNull();
  });
});
