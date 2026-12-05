import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionSummary } from "#/matches/components/turn_log.ts";
import { awbrnMapDocumentSchema, type AwbrnMapDocument } from "#/maps/map_document.ts";
import {
  initSync,
  WasmMatch,
  WasmMatchReview,
  type GameCommand,
  type Observation,
  type StoredActionEvent,
} from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import {
  nameSummaryOwner,
  seenActionSummary,
  type Viewer,
} from "./components/transition_summary.ts";
import type { MatchDurableObject } from "./match_durable_object.ts";
import { REVIEW_REFUSED, type ReviewSummariesMessage } from "./match_protocol.ts";
import { defaultMatchClock, type MatchSetup } from "./schemas.ts";
import {
  logLines,
  MAX_SUMMARY_SPAN,
  SeatSummaries,
  summarizeSteps,
  walkSeatSteps,
} from "./seat_summaries.ts";

initSync({ module: serverWasmModule });

const WIDTH = 16;
const HEIGHT = 5;
const PLAIN = 1;
const OS_HQ = 42;
const BM_HQ = 47;

const unit = (x: number, y: number, kind: string, faction: string) => ({
  position: [x, y] as [number, number],
  unit: kind,
  faction,
  hp: 10,
});

const FOG_STRIP_UNITS = [
  unit(3, 2, "infantry", "os"),
  unit(6, 2, "artillery", "bm"),
  unit(6, 4, "apc", "bm"),
  unit(12, 0, "tank", "bm"),
  unit(5, 2, "infantry", "bm"),
];

/**
 * A plain under fog. Orange Star holds one Infantry at 3, 2, which sees two
 * tiles round it. Blue Moon stands just outside that: an Artillery three tiles
 * off, an APC in the fog behind it, a Tank far away, and one Infantry in sight.
 */
function fogSetup(fogEnabled = true, units = FOG_STRIP_UNITS): MatchSetup {
  const terrain = Array.from({ length: WIDTH * HEIGHT }, () => PLAIN);
  terrain[2 * WIDTH + 0] = OS_HQ;
  terrain[2 * WIDTH + 15] = BM_HQ;
  const map: AwbrnMapDocument = awbrnMapDocumentSchema.parse({
    map_format: 1,
    width: WIDTH,
    height: HEIGHT,
    terrain,
    units,
    metadata: { name: "Fog strip", author: "test", player_count: 2 },
  });
  return {
    matchId: "seatsummary01",
    mapId: "000000000001",
    revision: 1,
    map,
    players: [
      { userId: "user_os", factionId: 1, team: null, startingFunds: 0, coId: 1 },
      { userId: "user_bm", factionId: 2, team: null, startingFunds: 0, coId: 1 },
    ],
    fogEnabled,
    startingFunds: 0,
    clock: defaultMatchClock,
    creatorUserId: "user_os",
  };
}

/** Blue Moon's unit on a tile, as Blue Moon sees it. */
function blueUnitAt(game: WasmMatch, x: number, y: number): number {
  const unit = (game.playerGameState(1).units ?? []).find(
    (each) => each.position.x === x && each.position.y === y,
  );
  if (!unit) throw new Error(`no Blue Moon unit at ${x}, ${y}`);
  return unit.id;
}

/**
 * Orange Star ends its turn. Blue Moon then moves its Tank inside the fog,
 * fires the Artillery from the fog at the Infantry, walks its Infantry out of
 * sight into the APC, and ends its turn.
 */
function playFogTurn(fogEnabled = true): {
  setup: MatchSetup;
  events: StoredActionEvent[];
  /** What the host sends somebody watching, after each action. */
  watched: unknown[];
  /** What the host sends a watcher who opens the match after the turn. */
  opening: unknown;
} {
  const setup = fogSetup(fogEnabled);
  const game = new WasmMatch(setup);
  const events: StoredActionEvent[] = [];
  const watched: unknown[] = [];
  const play = (slot: number, command: GameCommand) => {
    const response = game.process_action(slot, command);
    events.push(response.storedActionEvent);
    watched.push(response.spectatorMessage);
  };

  play(0, { type: "endTurn" });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 12, 0),
    path: [
      { x: 12, y: 0 },
      { x: 12, y: 1 },
      { x: 12, y: 2 },
      { x: 12, y: 3 },
      { x: 12, y: 4 },
    ],
    action: { type: "wait" },
  });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 6, 2),
    path: [{ x: 6, y: 2 }],
    action: { type: "attack", target: { x: 3, y: 2 } },
  });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 5, 2),
    path: [
      { x: 5, y: 2 },
      { x: 5, y: 3 },
      { x: 6, y: 3 },
      { x: 6, y: 4 },
    ],
    action: { type: "load", transport_id: blueUnitAt(game, 6, 4) },
  });
  play(1, { type: "endTurn" });
  const opening = game.spectatorGameState();
  game.free();
  return { setup, events, watched, opening };
}

/**
 * Two Infantry a tile apart in an open match: Orange Star ends its turn, and
 * Blue Moon's steps up and fires on Orange Star's. Each seat's line, live and
 * read back, is what the page says of it as it lands, against the board
 * before it.
 */
function playSameKindFight(): {
  setup: MatchSetup;
  events: StoredActionEvent[];
  live: Map<number, ActionSummary | null>[];
} {
  const setup = fogSetup(false, [unit(3, 2, "infantry", "os"), unit(5, 2, "infantry", "bm")]);
  const seat: Viewer = { type: "seat", nameOf: playerNames };
  const game = new WasmMatch(setup);
  const events: StoredActionEvent[] = [];
  const live = [0, 1].map(() => new Map<number, ActionSummary | null>());
  const pre = [0, 1].map((slot) => game.playerGameState(slot).observation);
  const play = (slot: number, command: GameCommand) => {
    const response = game.process_action(slot, command);
    events.push(response.storedActionEvent);
    for (const viewer of [0, 1]) {
      const { transition } = response.playerMessagesBySlot[String(viewer)]!;
      live[viewer]!.set(events.length, seenActionSummary(transition, pre[viewer]!, seat));
      pre[viewer] = transition.post;
    }
  };
  play(0, { type: "endTurn" });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 5, 2),
    path: [
      { x: 5, y: 2 },
      { x: 4, y: 2 },
    ],
    action: { type: "attack", target: { x: 3, y: 2 } },
  });
  play(1, { type: "endTurn" });
  game.free();
  return { setup, events, live };
}

/** The players' names, by the owner a unit names, as the page knows them. */
function playerNames(owner: string): string | null {
  return ({ "0": "Ash", "1": "Misty" } as Record<string, string>)[owner] ?? null;
}

const TANK_MOVE = 2;
const ARTILLERY_FIRE = 3;
const LOAD = 4;

/** What a seat's log says of each action of the fog turn, by boundary. */
function seatLines(slot: number): Map<number, ActionSummary | null> {
  const { setup, events } = playFogTurn();
  const review = new WasmMatchReview(setup, events);
  try {
    return summarizeSteps(review, slot, 1, events.length);
  } finally {
    review.free();
  }
}

/** Every tile and unit kind a seat was shown, before or after one action. */
function shownTo(observations: readonly Observation[]) {
  const tiles = new Set<string>();
  const kinds = new Set<string>();
  for (const observation of observations) {
    observation.board.tiles.forEach((row, y) =>
      row.forEach((tile, x) => {
        if (tile.visibility === "visible") tiles.add(`${x},${y}`);
      }),
    );
    for (const unit of observation.units) kinds.add(unit.kind);
  }
  return { tiles, kinds };
}

describe("a seat's log, said by the host", () => {
  it("says nothing of an enemy's move made wholly in the fog", () => {
    const line = seatLines(0).get(TANK_MOVE) ?? null;
    expect(line).toBeNull();
    // The seat that made it reads it in full.
    expect(seatLines(1).get(TANK_MOVE)).toMatchObject({
      unit: "tank",
      verb: "Moved",
      tile: { x: 12, y: 4 },
    });
  });

  it("says a shot from the fog hit the seat's unit, and not what fired it or from where", () => {
    const line = seatLines(0).get(ARTILLERY_FIRE);
    expect(line).toMatchObject({ unit: null, subject: "your Infantry", tile: { x: 3, y: 2 } });
    expect(line?.verb).toMatch(/^(Hit|Destroyed)$/);
    expect(JSON.stringify(line)).not.toMatch(/artillery/i);
    // Nor whose it was.
    expect(line).not.toHaveProperty("objectOwner");
  });

  it("does not name a transport the seat never saw an enemy board", () => {
    const line = seatLines(0).get(LOAD);
    expect(JSON.stringify(line ?? null)).not.toMatch(/apc/i);
    expect(line?.tile ?? null).not.toEqual({ x: 6, y: 4 });
    expect(seatLines(1).get(LOAD)).toMatchObject({ unit: "infantry", verb: "Loaded into" });
  });

  it("places and names only what the seat's own projection showed it", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    try {
      const lines = summarizeSteps(review, 0, 1, events.length);
      let walked = 0;
      walkSeatSteps(review, 0, 1, events.length, (index, action, pre) => {
        walked += 1;
        const line = lines.get(index) ?? null;
        const { tiles, kinds } = shownTo([pre, action.post]);
        if (line?.tile) expect(tiles).toContain(`${line.tile.x},${line.tile.y}`);
        if (line?.unit) expect(kinds).toContain(line.unit);
      });
      expect(walked).toBe(events.length);
    } finally {
      review.free();
    }
  });

  it("rebuilds from the tiles each action changed the board the seat stood at", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    try {
      for (const slot of [0, 1]) {
        const walked: { index: number; pre: Observation; post: Observation }[] = [];
        walkSeatSteps(review, slot, 2, events.length, (index, action, pre) => {
          walked.push({ index, pre, post: action.post });
        });
        expect(walked.map(({ index }) => index)).toEqual(
          Array.from({ length: events.length - 1 }, (_, offset) => offset + 2),
        );
        for (const { index, pre, post } of walked) {
          expect(pre).toEqual(review.seek(index - 1, slot).observation);
          expect(post).toEqual(review.seek(index, slot).observation);
        }
      }
    } finally {
      review.free();
    }
  });

  it("stops a run at the step whose reader throws, and throws that", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    try {
      const seen: string[] = [];
      expect(() =>
        review.seatSteps(0, 1, events.length, (step) => {
          seen.push(step.type === "before" ? "before" : String(step.index));
          if (seen.length === 3) throw new Error("the reader gave up");
        }),
      ).toThrow(/the reader gave up/);
      expect(seen).toEqual(["before", "1", "2"]);
      // The review is free to read again.
      expect(review.seek(2, 0).index).toBe(2);
    } finally {
      review.free();
    }
  });

  it("keeps a run within its bounds and replays only what it has not said", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    let replayed = 0;
    const counting = {
      latestIndex: () => review.latestIndex(),
      seatSteps: (...args: Parameters<WasmMatchReview["seatSteps"]>) => {
        replayed += args[2] - args[1] + 1;
        return review.seatSteps(...args);
      },
    };
    try {
      const summaries = new SeatSummaries(counting);
      const answer = summaries.read(1, 0, MAX_SUMMARY_SPAN * 4);
      expect(answer.first).toBe(1);
      expect(answer.last).toBe(events.length);
      expect(replayed).toBe(events.length);
      summaries.read(1, 2, 4);
      expect(replayed).toBe(events.length);
      summaries.read(0, 2, 4);
      expect(replayed).toBe(events.length + 3);

      // A run past the log is the empty run just after it, however far.
      for (const first of [events.length + 1, 2 ** 53, 1e300]) {
        expect(summaries.read(1, first, first + 5)).toEqual({
          first: events.length + 1,
          last: events.length,
          lines: [],
        });
      }
      expect(replayed).toBe(events.length + 3);
    } finally {
      review.free();
    }
  });
});

/**
 * What the host sends the connections it accepted, from now on or from the
 * last `clear`. Only its own sockets are read, and every socket still sends:
 * one that swallowed what it was given would swallow the test runner's own
 * report of a failure, and the run would never end.
 */
function readHostSends(instance: MatchDurableObject) {
  const send = vi.spyOn(WebSocket.prototype, "send");
  let from = send.mock.calls.length;
  return {
    sent(): { type: string; activeSlot?: number }[] {
      const host = new Set(instance["ctx"].getWebSockets());
      return send.mock.calls.flatMap(([text], index) =>
        index >= from && host.has(send.mock.contexts[index] as WebSocket)
          ? [JSON.parse(String(text))]
          : [],
      );
    },
    clear() {
      from = send.mock.calls.length;
    },
  };
}

/** Close the host's connections and clear its alarm, however the test ended. */
async function closeHost(instance: MatchDurableObject): Promise<void> {
  for (const ws of instance["ctx"].getWebSockets()) ws.close(1000, "the test is over");
  await instance["ctx"].storage.deleteAlarm();
}

/** A socket the host answers on, signed in as one seat or as nobody. */
function socket(slotIndex: number | null, userId: string) {
  const sent: unknown[] = [];
  const ws = {
    deserializeAttachment: () => ({ userId, slotIndex }),
    send: (text: string) => sent.push(JSON.parse(text)),
  } as unknown as WebSocket;
  return { ws, sent };
}

describe("asking the match host for a seat's log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function ask(
    slotIndex: number | null,
    message: object,
    fogEnabled = true,
  ): Promise<ReviewSummariesMessage> {
    const { setup, events } = playFogTurn(fogEnabled);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    return runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(slotIndex, slotIndex === null ? "watcher" : "someone");
      await instance.webSocketMessage(ws, JSON.stringify(message));
      expect(sent).toHaveLength(1);
      return sent[0] as ReviewSummariesMessage;
    });
  }

  it("keeps the review and tells the page only that the run failed when it cannot say it", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(0, "someone");
      await instance.webSocketMessage(ws, JSON.stringify({ type: "reviewSeek", index: 2 }));
      const review = instance["review"];
      expect(review).not.toBeNull();
      expect(sent.at(-1)).toMatchObject({ type: "reviewState" });

      vi.spyOn(WasmMatchReview.prototype, "seatSteps").mockImplementation(() => {
        throw new Error("the log does not replay");
      });
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSummaries", first: 1, last: 5 }),
      );
      expect(sent.at(-1)).toEqual({
        type: "reviewSummaries",
        slotIndex: 0,
        first: 0,
        last: -1,
        lines: [],
        failed: true,
      });
      expect(sent.some((message) => (message as { type: string }).type === "error")).toBe(false);
      expect(instance["review"]).toBe(review);
      expect(errors).toHaveBeenCalled();

      // The review still reads, at the boundary the viewer left it on.
      vi.restoreAllMocks();
      await instance.webSocketMessage(ws, JSON.stringify({ type: "reviewSeek", index: 3 }));
      expect(sent.at(-1)).toMatchObject({ type: "reviewState" });
      expect(instance["review"]).toBe(review);
    });
  });

  it("refuses a malformed question about the past without reading it as an order", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(0, "someone");
      // Never an untied error, which the page would take for its own move
      // refused and undo.
      for (const malformed of [
        { type: "reviewSummaries", first: 4, last: 2 },
        { type: "reviewSeek", index: "two" },
      ]) {
        await instance.webSocketMessage(ws, JSON.stringify(malformed));
      }
      // Each is refused as the question it was, so a page waiting on a seek
      // hears its answer.
      expect(sent).toEqual([
        { type: "reviewSummaries", slotIndex: 0, first: 0, last: -1, lines: [], failed: true },
        { type: "reviewFailed", request: "reviewSeek", message: "invalid review request" },
      ]);
    });
  });

  it("answers a seek it could not make as a seek, and lets the cursor go", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(0, "someone");
      await instance.webSocketMessage(ws, JSON.stringify({ type: "reviewSeek", index: 2 }));
      const review = instance["review"] as WasmMatchReview;
      const freed = vi.spyOn(review, "free");

      vi.spyOn(WasmMatchReview.prototype, "seek").mockImplementation(() => {
        throw new Error("the log does not replay");
      });
      await instance.webSocketMessage(ws, JSON.stringify({ type: "reviewSeek", index: 3 }));
      expect(sent.at(-1)).toEqual({
        type: "reviewFailed",
        request: "reviewSeek",
        message: expect.any(String),
      });
      expect(sent.some((message) => (message as { type: string }).type === "error")).toBe(false);
      expect(instance["review"]).toBeNull();
      expect(freed).toHaveBeenCalledOnce();
    });
  });

  it("answers for the seat the connection signed in as, whatever seat the question names", async () => {
    const answer = await ask(0, { type: "reviewSummaries", first: 1, last: 5, slotIndex: 1 });
    expect(answer.type).toBe("reviewSummaries");
    expect(answer.slotIndex).toBe(0);
    const tankMove = answer.lines.find((line) => line.index === TANK_MOVE);
    expect(tankMove).toBeUndefined();
    expect(JSON.stringify(answer)).not.toMatch(/tank|artillery|apc/i);
    expect(answer.lines.find((line) => line.index === ARTILLERY_FIRE)?.summary).toMatchObject({
      subject: "your Infantry",
    });
  });

  it("tells somebody watching an open match whose each unit was, and never says your", async () => {
    const answer = await ask(null, { type: "reviewSummaries", first: 1, last: 5 }, false);
    expect(answer).toMatchObject({ type: "reviewSummaries", slotIndex: null, failed: false });
    expect(answer.lines.find((line) => line.index === ARTILLERY_FIRE)?.summary).toEqual({
      unit: "artillery",
      verb: "Attacked",
      object: "Infantry",
      objectOwner: "0",
      tile: { x: 3, y: 2 },
    });
    expect(answer.lines.find((line) => line.index === TANK_MOVE)?.summary).toMatchObject({
      unit: "tank",
      verb: "Moved",
    });
    expect(JSON.stringify(answer)).not.toMatch(/your/i);
  });

  it("tells somebody watching a fogged match nothing", async () => {
    const answer = await ask(null, { type: "reviewSummaries", first: 1, last: 5, slotIndex: 1 });
    expect(answer).toEqual({
      type: "reviewSummaries",
      slotIndex: null,
      first: 0,
      last: -1,
      lines: [],
      failed: false,
    });
  });
});

describe("choosing between what the page saw and what the host told it", () => {
  const line = (subject: string) => ({ subject }) as unknown as ActionSummary;

  it("keeps what the page saw against the board before, and the host's line otherwise", () => {
    const seen = new Map([
      [1, { summary: line("seen with its board"), isMeasured: true }],
      [2, { summary: line("read back without one"), isMeasured: false }],
      [3, { summary: line("only seen"), isMeasured: false }],
    ]);
    const told = new Map([
      [1, line("told 1")],
      [2, line("told 2")],
      [4, line("told 4")],
    ]);
    const lines = logLines(seen, told);
    expect([...lines.keys()].sort()).toEqual([1, 2, 3, 4]);
    expect(lines.get(1)).toEqual(line("seen with its board"));
    expect(lines.get(2)).toEqual(line("told 2"));
    expect(lines.get(3)).toEqual(line("only seen"));
    expect(lines.get(4)).toEqual(line("told 4"));
  });
});

describe("an open match's log, said to a seat and to somebody watching", () => {
  const lines = (slot: number | null) => {
    const { setup, events } = playFogTurn(false);
    const review = new WasmMatchReview(setup, events);
    try {
      return new SeatSummaries(review).read(slot, 1, events.length).lines;
    } finally {
      review.free();
    }
  };
  const fire = (slot: number | null) =>
    lines(slot).find((line) => line.index === ARTILLERY_FIRE)?.summary;

  it("names the seat's own unit as its own, and the other seat's by kind", () => {
    expect(fire(0)).toMatchObject({ unit: "artillery", object: "your Infantry" });
    expect(fire(1)).toMatchObject({ unit: "artillery", object: "Infantry" });
  });

  it("reads back each seat's line as the page said it live, players named alike", () => {
    const { setup, events, live } = playSameKindFight();
    const review = new WasmMatchReview(setup, events);
    try {
      const summaries = new SeatSummaries(review);
      for (const slot of [0, 1]) {
        // The host names no player: the page names the owner it left, as it
        // does with the lines it is told.
        const readBack = new Map(
          summaries
            .read(slot, 1, events.length)
            .lines.map((line) => [
              line.index,
              line.summary && nameSummaryOwner(line.summary, playerNames, "seat"),
            ]),
        );
        const said = new Map([...live[slot]!].filter(([, line]) => line !== null));
        expect(readBack).toEqual(said);
      }
      // Misty's Infantry fired on one of the same kind, named by its player.
      expect(live[1]!.get(2)).toMatchObject({ unit: "infantry", object: "Ash's Infantry" });
      expect(summaries.read(1, 2, 2).lines[0]?.summary).toMatchObject({
        object: "Infantry",
        objectOwner: "0",
      });
    } finally {
      review.free();
    }
  });

  it("names a unit's owner to somebody watching, though the board is a seat's", () => {
    expect(fire(null)).toMatchObject({ unit: "artillery", object: "Infantry", objectOwner: "0" });
    expect(nameSummaryOwner(fire(null)!, playerNames, "watcher").object).toBe("Ash's Infantry");
    expect(JSON.stringify(lines(null))).not.toMatch(/your/i);
  });
});

/**
 * Every unit a message names, at any depth, but the map's: the units a map
 * opens with are the map's own, published with it.
 */
function unitsIn(message: unknown): unknown[] {
  if (Array.isArray(message)) return message.flatMap(unitsIn);
  if (typeof message !== "object" || message === null) return [];
  return Object.entries(message).flatMap(([key, value]) =>
    key === "map"
      ? []
      : key === "units" && Array.isArray(value)
        ? [...value, ...unitsIn(value)]
        : unitsIn(value),
  );
}

describe("somebody watching a fogged match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is sent nothing as the seats act, and no board or unit on opening the match", () => {
    const { watched, opening } = playFogTurn();
    // Nothing at all, so neither how many actions a seat takes nor when.
    expect(watched.length).toBeGreaterThan(0);
    for (const message of watched) {
      expect(message).toBeUndefined();
    }
    expect(opening).not.toHaveProperty("gameState.observation");
    expect(unitsIn([watched, opening])).toEqual([]);
  });

  it("opens on the map alone, told the match is fogged, with null for the board", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        // The match lets this watcher in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "watcher",
          setup,
        );
        const sent = host.sent();
        const opening = sent.find((message) => message.type === "initialBoard");
        expect(opening).toMatchObject({ type: "initialBoard", gameState: null });
        expect(sent).toContainEqual({ type: "spectatorNotice", fogActive: true });
        expect(sent).toContainEqual(
          expect.objectContaining({ type: "connected", slotIndex: null }),
        );
        expect(unitsIn(sent)).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is sent the clock as a turn ends, and not as a seat acts within it", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        // Orange Star has ended its turn: Blue Moon is on the move.
        instance["appendEvent"]({ kind: "action", payload: events[0]! });
        // The match lets this watcher in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "watcher",
          setup,
        );
        expect(host.sent()).toContainEqual(
          expect.objectContaining({ type: "clock", activeSlot: 1 }),
        );
        host.clear();

        const seat = socket(1, "user_bm");
        const [, ...blueTurn] = events;
        for (const event of blueTurn) {
          await instance.webSocketMessage(seat.ws, JSON.stringify(event.command));
        }
        expect(seat.sent).toEqual([]);
        // Nothing for the moves, which would say when Blue Moon acted; the
        // turn's end hands the turn on, and every connection is told.
        expect(host.sent()).toEqual([expect.objectContaining({ type: "clock", activeSlot: 0 })]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is refused every reading of the past, and the match is not rebuilt to say so", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const rebuild = vi.spyOn(instance as unknown as { loadReview(): unknown }, "loadReview");
      const { ws, sent } = socket(null, "watcher");
      for (const question of [
        { type: "reviewOutline" },
        { type: "reviewSeek", index: 2 },
        { type: "reviewSeek", index: null },
        { type: "reviewSummaries", first: 1, last: 5 },
      ]) {
        await instance.webSocketMessage(ws, JSON.stringify(question));
      }
      const refused = (request: string) => ({
        type: "reviewFailed",
        request,
        message: REVIEW_REFUSED,
      });
      expect(sent).toEqual([
        refused("reviewOutline"),
        refused("reviewSeek"),
        refused("reviewSeek"),
        { type: "reviewSummaries", slotIndex: null, first: 0, last: -1, lines: [], failed: false },
      ]);
      expect(rebuild).not.toHaveBeenCalled();

      // A seat of the same match is answered as before.
      const seat = socket(0, "user_os");
      await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "reviewSeek", index: 2 }));
      expect(seat.sent[0]).toMatchObject({ type: "reviewState", index: 2 });
      expect((seat.sent[0] as { observation: unknown }).observation).not.toBeNull();
    });
  });

  it("is still shown an open match's board on reading it back", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(null, "watcher");
      await instance.webSocketMessage(ws, JSON.stringify({ type: "reviewSeek", index: 3 }));
      const [state] = sent as { observation: { units: unknown[] } | null }[];
      expect(state?.observation?.units.length).toBeGreaterThan(0);
    });
  });
});
