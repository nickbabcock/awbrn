import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { blueUnitAt, fogSetup, playFogTurn, socket, unit } from "../../test/match_host_fixture.ts";
import { shown } from "../../test/log_words.ts";
import type { LogLine } from "#/matches/log_line.ts";
import {
  WasmMatch,
  WasmMatchReview,
  type Observation,
  type StoredActionEvent,
} from "#/wasm/awbrn_server.js";
import { seenLogLine } from "./components/transition_summary.ts";
import { arrivalBoard, type PlayerCommand, type ReviewSummariesMessage } from "./match_protocol.ts";
import type { MatchSetup } from "./schemas.ts";
import { logLines } from "./match_session_machine.ts";
import {
  MAX_SUMMARY_SPAN,
  SeatSummaries,
  type SeatStepsSource,
  summarizeSteps,
  walkSeatSteps,
} from "./seat_summaries.ts";

startDurableObjectBeforeTests(exports.MatchDurableObject);

/**
 * Two Infantry a tile apart in an open match: Orange Star ends its turn, and
 * Blue Moon's steps up and fires on Orange Star's. Each seat's line, live and
 * read back, is what the page says of it as it lands, against the board
 * before it.
 */
function playSameKindFight(): {
  setup: MatchSetup;
  events: StoredActionEvent[];
  live: Map<number, LogLine | null>[];
} {
  const setup = fogSetup(false, [unit(3, 2, "infantry", "os"), unit(5, 2, "infantry", "bm")]);
  const game = new WasmMatch(setup);
  const events: StoredActionEvent[] = [];
  const live = [0, 1].map(() => new Map<number, LogLine | null>());
  const pre = [0, 1].map((slot) => game.playerGameState(slot).observation);
  const play = (slot: number, command: PlayerCommand) => {
    const response = game.process_action(slot, command);
    events.push(response.storedActionEvent);
    for (const viewer of [0, 1]) {
      const { transition } = response.playerMessagesBySlot[String(viewer)]!;
      live[viewer]!.set(events.length, seenLogLine(transition, pre[viewer]!, "seat"));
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
function seatLines(slot: number): Map<number, ReturnType<typeof shown>> {
  const lines = seatLogLines(slot);
  return new Map([...lines].map(([index, line]) => [index, shown(line, playerNames)]));
}

/** {@link seatLines}, as the host sends them: data, which the page says. */
function seatLogLines(slot: number): Map<number, LogLine | null> {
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
    // Nor whose it was: the one unit it names is the seat's own.
    expect(JSON.stringify(seatLogLines(0).get(ARTILLERY_FIRE))).not.toMatch(/"owner":"/);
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
        const line = shown(lines.get(index));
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
        const boardAt = (index: number) => {
          const arrival = review.seek(events.length, index, slot)?.arrival;
          return arrival ? arrivalBoard(arrival) : null;
        };
        for (const { index, pre, post } of walked) {
          expect(pre).toEqual(boardAt(index - 1));
          expect(post).toEqual(boardAt(index));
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
      expect(review.seek(events.length, 2, 0)?.index).toBe(2);
    } finally {
      review.free();
    }
  });

  it("keeps a run within its bounds and replays only what it has not said", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    let replayed = 0;
    const counting = {
      mayRead: (slot?: number | null) => review.mayRead(slot),
      latestIndex: () => review.latestIndex(),
      seatSteps: (...args: Parameters<WasmMatchReview["seatSteps"]>) => {
        replayed += args[2] - args[1] + 1;
        return review.seatSteps(...args);
      },
    };
    try {
      const summaries = new SeatSummaries(counting);
      const answer = summaries.read(1, 0, MAX_SUMMARY_SPAN * 4)!;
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

describe("a run of the log too long to say at once", () => {
  it("is cut to the span one question may ask about, and only that is replayed", () => {
    const asked: [number | null | undefined, number, number][] = [];
    const longLog: SeatStepsSource = {
      mayRead: () => true,
      latestIndex: () => 10_000,
      seatSteps: (slot, first, last) => {
        asked.push([slot, first, last]);
        return true;
      },
    };
    const summaries = new SeatSummaries(longLog);
    expect(summaries.read(0, 1, 10_000)).toEqual({ first: 1, last: MAX_SUMMARY_SPAN, lines: [] });
    expect(summaries.read(null, 300, 9_000)).toEqual({
      first: 300,
      last: 300 + MAX_SUMMARY_SPAN - 1,
      lines: [],
    });
    expect(asked).toEqual([
      [0, 1, MAX_SUMMARY_SPAN],
      [null, 300, 300 + MAX_SUMMARY_SPAN - 1],
    ]);
  });
});

describe("one review's lines, said to each seat in turn", () => {
  it("never answers a seat from what another seat was told", () => {
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    const alone = new WasmMatchReview(setup, events);
    try {
      const shared = new SeatSummaries(review);
      // Blue Moon asks first, and is told of its own Tank and Artillery.
      const blue = shared.read(1, 1, events.length);
      expect(JSON.stringify(blue)).toMatch(/tank/i);
      // Orange Star then asks the same review about the same run, and is
      // told only what it was shown: as much as a review of its own says.
      const orange = shared.read(0, 1, events.length);
      expect(orange).toEqual(new SeatSummaries(alone).read(0, 1, events.length));
      expect(JSON.stringify(orange)).not.toMatch(/tank|artillery|apc/i);
      // And somebody watching a fogged match is told nothing of either.
      expect(shared.read(null, 1, events.length)).toBeNull();
    } finally {
      review.free();
      alone.free();
    }
  });
});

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
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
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
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(0, "someone");
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 2, seek: 1 }),
      );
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
      expect(sent.at(-1)).toEqual({ type: "reviewSummaries", slotIndex: 0, outcome: "failed" });
      expect(sent.some((message) => (message as { type: string }).type === "error")).toBe(false);
      expect(instance["review"]).toBe(review);
      expect(errors).toHaveBeenCalled();

      // The review still reads, at the boundary the viewer left it on.
      vi.restoreAllMocks();
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 3, seek: 1 }),
      );
      expect(sent.at(-1)).toMatchObject({ type: "reviewState" });
      expect(instance["review"]).toBe(review);
    });
  });

  it("refuses a malformed question about the past without reading it as an order", async () => {
    const { setup, events } = playFogTurn();
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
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
        { type: "reviewSummaries", slotIndex: 0, outcome: "failed" },
        {
          type: "reviewFailed",
          request: "reviewSeek",
          reason: "failed",
          detail: "invalid review request",
        },
      ]);
    });
  });

  it("answers a seek it could not make as a seek, and lets the cursor go", async () => {
    const { setup, events } = playFogTurn();
    const stub = exports.MatchDurableObject.get(
      exports.MatchDurableObject.idFromName(`test-${crypto.randomUUID()}`),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(0, "someone");
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 2, seek: 1 }),
      );
      const review = instance["review"] as WasmMatchReview;
      const freed = vi.spyOn(review, "free");

      vi.spyOn(WasmMatchReview.prototype, "seek").mockImplementation(() => {
        throw new Error("the log does not replay");
      });
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 3, seek: 1 }),
      );
      expect(sent.at(-1)).toEqual({
        type: "reviewFailed",
        request: "reviewSeek",
        reason: "failed",
        detail: expect.any(String),
        seek: 1,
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
    if (answer.outcome !== "said") throw new Error(`the run was ${answer.outcome}`);
    const tankMove = answer.lines.find((line) => line.index === TANK_MOVE);
    expect(tankMove).toBeUndefined();
    expect(JSON.stringify(answer)).not.toMatch(/tank|artillery|apc/i);
    expect(
      shown(answer.lines.find((line) => line.index === ARTILLERY_FIRE)?.summary),
    ).toMatchObject({
      subject: "your Infantry",
    });
  });

  it("sends each line as data, and no words", async () => {
    for (const slot of [0, null]) {
      const answer = await ask(slot, { type: "reviewSummaries", first: 1, last: 5 }, false);
      if (answer.outcome !== "said") throw new Error(`the run was ${answer.outcome}`);
      expect(answer.lines.length).toBeGreaterThan(0);
      for (const { summary } of answer.lines) expect(typeof summary.kind).toBe("string");
      // The words the page shows are made on the page: none goes over the wire.
      const text = JSON.stringify(answer);
      expect(text).not.toMatch(/"(verb|object|subject|objectOwner)"/);
      expect(text).not.toMatch(/Moved|Attacked|Destroyed|Hit|Infantry|Artillery|Tank|your /);
    }
  });

  it("tells somebody watching an open match whose each unit was, and never says your", async () => {
    const answer = await ask(null, { type: "reviewSummaries", first: 1, last: 5 }, false);
    expect(answer).toMatchObject({ type: "reviewSummaries", slotIndex: null, outcome: "said" });
    if (answer.outcome !== "said") throw new Error(`the run was ${answer.outcome}`);
    expect(answer.lines.find((line) => line.index === ARTILLERY_FIRE)?.summary).toEqual({
      kind: "attacked",
      unit: "artillery",
      result: "damaged",
      target: { isOwn: false, unit: "infantry", owner: "0" },
      tile: { x: 3, y: 2 },
    });
    expect(shown(answer.lines.find((line) => line.index === TANK_MOVE)?.summary)).toMatchObject({
      unit: "tank",
      verb: "Moved",
    });
    expect(JSON.stringify(answer)).not.toMatch(/"isOwn":true/);
  });

  it("tells somebody watching a fogged match nothing", async () => {
    const answer = await ask(null, { type: "reviewSummaries", first: 1, last: 5, slotIndex: 1 });
    expect(answer).toEqual({ type: "reviewSummaries", slotIndex: null, outcome: "withheld" });
  });
});

describe("choosing between what the page saw and what the host told it", () => {
  const line = (subject: string) => ({ subject }) as unknown as LogLine;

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
      return new SeatSummaries(review).read(slot, 1, events.length)!.lines;
    } finally {
      review.free();
    }
  };
  const fire = (slot: number | null) =>
    lines(slot).find((line) => line.index === ARTILLERY_FIRE)?.summary;

  it("names the seat's own unit as its own, and the other seat's by kind", () => {
    expect(shown(fire(0))).toMatchObject({ unit: "artillery", object: "your Infantry" });
    expect(shown(fire(1))).toMatchObject({ unit: "artillery", object: "Infantry" });
  });

  it("reads back each seat's line as the page said it live, players named alike", () => {
    const { setup, events, live } = playSameKindFight();
    const review = new WasmMatchReview(setup, events);
    try {
      const summaries = new SeatSummaries(review);
      for (const slot of [0, 1]) {
        // The host names no player, and nor does the page's own line: the
        // page names the owner as it says either.
        const readBack = new Map(
          summaries.read(slot, 1, events.length)!.lines.map((line) => [line.index, line.summary]),
        );
        const said = new Map([...live[slot]!].filter(([, line]) => line !== null));
        expect(readBack).toEqual(said);
      }
      // Misty's Infantry fired on one of the same kind, named by its player.
      expect(shown(live[1]!.get(2), playerNames)).toMatchObject({
        unit: "infantry",
        object: "Ash's Infantry",
      });
      expect(summaries.read(1, 2, 2)!.lines[0]?.summary).toMatchObject({
        target: { isOwn: false, unit: "infantry", owner: "0" },
      });
    } finally {
      review.free();
    }
  });

  it("names a unit's owner to somebody watching, though the board is a seat's", () => {
    expect(fire(null)).toMatchObject({
      unit: "artillery",
      target: { isOwn: false, unit: "infantry", owner: "0" },
    });
    expect(shown(fire(null), playerNames, "watcher")?.object).toBe("Ash's Infantry");
    expect(shown(fire(null), undefined, "watcher")?.object).toBe("Infantry");
    expect(JSON.stringify(lines(null))).not.toMatch(/"isOwn":true/);
  });
});
