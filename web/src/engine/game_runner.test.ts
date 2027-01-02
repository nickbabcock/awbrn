import { chooseAnimations, useAnimationsChoice } from "./board_animations.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { Observation, ObservedTransition } from "#/wasm/awbrn_server.js";
import {
  GameRunner,
  type BoardHandle,
  type BoardOutcome,
  type MatchBoardKey,
} from "./game_runner.ts";
import type { BoardNews } from "./event_post.ts";
import { reportCrash } from "#/crash_report.ts";
import * as chooseRenderer from "./render/choose_renderer.ts";
import type { CanvasCourierSurface, CanvasCourierTransport } from "#/canvas_courier/index.ts";
import type { GameWorker } from "./worker_types.ts";
import type { GameEvent, InspectedUnitReadout } from "#/wasm/awbrn_wasm.js";
import { useGameStore } from "./store.ts";
import { MatchSession } from "#/matches/match_session.ts";
import type { MatchWebSocketMessage } from "#/matches/match_protocol.ts";

vi.mock("#/crash_report.ts", async (original) => ({
  ...(await original<typeof import("#/crash_report.ts")>()),
  reportCrash: vi.fn(),
}));

type GameInstance = Awaited<ReturnType<GameWorker["createGame"]>>;

/** A game that accepts the motion preference every new game is given. */
function bareGame(): GameInstance {
  return {
    setReducedMotion: vi.fn().mockResolvedValue(undefined),
    setStillBoard: vi.fn().mockResolvedValue(undefined),
    setCoarsePointer: vi.fn().mockResolvedValue(undefined),
  } as unknown as GameInstance;
}

/** A page whose `media` query answers `matches`, and changes when told. */
function stubMediaQuery(media: string, matches: boolean) {
  const query = {
    matches,
    listeners: new Set<(event: MediaQueryListEvent) => void>(),
    addEventListener(_type: "change", listener: (event: MediaQueryListEvent) => void) {
      this.listeners.add(listener);
    },
    removeEventListener(_type: "change", listener: (event: MediaQueryListEvent) => void) {
      this.listeners.delete(listener);
    },
    change(matches: boolean) {
      this.matches = matches;
      for (const listener of this.listeners) listener({ matches } as MediaQueryListEvent);
    },
  };
  vi.stubGlobal("window", {
    matchMedia: (asked: string) => (asked === media ? query : { matches: false }),
  });
  return query;
}

/** A page whose motion preference the test controls. */
function stubMotionPreference(reduced: boolean) {
  return stubMediaQuery("(prefers-reduced-motion: reduce)", reduced);
}

function surfaceFixture() {
  const runner = new GameRunner();
  const createGame = vi.fn<GameWorker["createGame"]>();
  const internals = runner as unknown as {
    game: GameInstance | undefined;
    createGamePromise: Promise<GameInstance> | undefined;
    startSurface(surface: CanvasCourierSurface, transport: CanvasCourierTransport): void;
    getWorker(): GameWorker;
    handleGameEvent(event: GameEvent): void;
  };
  vi.spyOn(internals, "getWorker").mockReturnValue({ createGame } as unknown as GameWorker);
  const surface = {
    canvas: {} as HTMLCanvasElement,
    offscreen: { width: 300, height: 150 } as OffscreenCanvas,
  };
  const inputConfig = { buffer: new SharedArrayBuffer(64 + 8 * 32), capacity: 8 };
  const transport = {
    currentSize: () => ({ width: 960, height: 640, scaleFactor: 2 }),
    inputConfig,
  } as CanvasCourierTransport;
  return { runner, internals, createGame, surface, transport };
}

describe("GameRunner surface lifecycle", () => {
  it("does not restore a game or process its events after disposal", async () => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    const handleEvent = vi.spyOn(internals, "handleGameEvent");
    let resolve!: (game: GameInstance) => void;
    createGame.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    internals.startSurface(surface, transport);
    const pending = internals.createGamePromise!;
    expect(surface.offscreen).toMatchObject({ width: 960, height: 640 });
    expect(createGame.mock.calls[0]![3]).toBe(transport.inputConfig);

    runner.dispose();
    (createGame.mock.calls[0]![4]! as unknown as (news: BoardNews) => void)({
      board: 0,
      events: [{ type: "NewDay", day: 7 }],
    });
    resolve(bareGame());
    await pending;

    expect(handleEvent).not.toHaveBeenCalled();
    expect(internals.game).toBeUndefined();
    expect(internals.createGamePromise).toBeUndefined();
  });

  it("keeps the new game when an earlier surface completes initialization", async () => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    let resolve!: (game: GameInstance) => void;
    createGame.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    internals.startSurface(surface, transport);
    const earlier = internals.createGamePromise!;

    const currentGame = bareGame();
    createGame.mockResolvedValueOnce(currentGame);
    internals.startSurface({ ...surface, offscreen: {} as OffscreenCanvas }, transport);
    await internals.createGamePromise;
    resolve(bareGame());
    await earlier;

    expect(internals.game).toBe(currentGame);
    expect(createGame).toHaveBeenCalledTimes(2);
    runner.dispose();
  });
});

describe("a GameRunner whose engine fails", () => {
  /** A browser that gives a canvas WebGL2, or does not. */
  const probes = (webgl2: boolean) =>
    vi
      .spyOn(chooseRenderer, "probeRendererCapabilities")
      .mockReturnValue({ webgl2, webgpu: false });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(reportCrash).mockClear();
  });

  it("ends the worker of a crashed engine, says so and reports it", async () => {
    probes(true);
    const { runner, crashes } = await boardFixture({});
    const terminate = vi.fn();
    (runner as unknown as { rawWorker: unknown }).rawWorker = { terminate };
    const heard = vi.fn();
    runner.onEngineFailure(heard);
    expect(runner.engineFailure).toBeNull();
    crashes();
    expect(terminate).toHaveBeenCalledOnce();
    expect(runner.engineFailure).toBe("crashed");
    expect(heard).toHaveBeenCalledOnce();
    expect(reportCrash).toHaveBeenCalledExactlyOnceWith("browser.engine_crashed", {
      message: "no such tile",
    });
    runner.dispose();
  });

  it.each([
    [true, "unstarted"],
    [false, "noWebgl2"],
  ] as const)("says why an engine was not made (WebGL2: %s): %s", async (webgl2, failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    probes(webgl2);
    const { runner, fail } = await boardFixture({}, { ready: false });
    await fail(new Error("no engine"));
    expect(runner.engineFailure).toBe(failure);
    // A browser that cannot draw is not a fault of ours to hear about.
    expect(reportCrash).toHaveBeenCalledTimes(webgl2 ? 1 : 0);
    runner.dispose();
  });

  it("says so when the worker's script does not load", () => {
    probes(true);
    const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
    vi.stubGlobal(
      "Worker",
      vi.fn(function () {
        return worker;
      }),
    );
    const runner = new GameRunner();
    void runner.readMovePlanner(new Uint8Array());
    worker.dispatchEvent(new Event("error"));
    expect(runner.engineFailure).toBe("unstarted");
    runner.dispose();
  });
});

describe("a disposed GameRunner", () => {
  it("starts no engine for a page that asks it for one after an await", async () => {
    const runner = new GameRunner();
    const internals = runner as unknown as { worker: unknown; rawWorker: unknown };
    runner.dispose();
    const asks: Promise<unknown>[] = [
      runner.readMovePlanner(new Uint8Array()),
      runner.forecastBattle({} as never),
      runner.loadBattleCatalog(),
      runner.loadEditorPalette(null),
      runner.loadReplay(new Uint8Array()).accepted,
      runner.zoomStep(1),
    ];
    // Refused before a worker is spawned: only a refusal says so here, where
    // spawning one is itself refused.
    for (const asked of asks) await expect(asked).rejects.toThrow("GameRunner is disposed");
    expect(internals.worker).toBeUndefined();
    expect(internals.rawWorker).toBeUndefined();
  });
});

describe("GameRunner renderer surfaces", () => {
  // Bevy draws on the page's canvas alone, Pixi likewise, and comparing them
  // gives Pixi the page's canvas and Bevy the companion, the same size.
  it.each([
    ["bevy", false, ["bevy"]],
    ["pixi", false, ["pixi"]],
    ["compare", true, ["pixi", "bevy"]],
  ] as const)("gives %s its canvases", async (mode, hasCompanion, drawn) => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    (internals as unknown as { mode: string }).mode = mode;
    // The worker sets the comparisons up itself: the runner asks nothing of
    // them until a tool does.
    const game = { ...bareGame(), parity: vi.fn() };
    createGame.mockResolvedValue(game as unknown as GameInstance);
    const companion = {
      canvas: {} as HTMLCanvasElement,
      offscreen: { width: 300, height: 150 } as OffscreenCanvas,
    };
    internals.startSurface(hasCompanion ? { ...surface, companion } : surface, transport);
    await internals.createGamePromise;

    // By identity: both canvases are the same size once laid out.
    const { mode: given, ...canvases } = createGame.mock.calls[0]![0] as Record<string, unknown>;
    expect(given).toBe(mode);
    expect(Object.keys(canvases)).toEqual(drawn);
    expect(canvases[drawn[0]]).toBe(surface.offscreen);
    if (hasCompanion) {
      expect(canvases[drawn[1]!]).toBe(companion.offscreen);
      expect(companion.offscreen).toMatchObject({ width: 960, height: 640 });
    }
    expect(game.parity).not.toHaveBeenCalled();
    expect(internals.game).toBe(game);
    runner.dispose();
  });

  it("asks each game for its tools once", async () => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    const tools = () => ({
      ...bareGame(),
      debug: vi.fn(async () => ({ label: "debug" })),
      parity: vi.fn(async () => null),
    });
    const first = tools();
    const second = tools();
    createGame.mockResolvedValueOnce(first as unknown as GameInstance);
    createGame.mockResolvedValueOnce(second as unknown as GameInstance);
    internals.startSurface(surface, transport);
    await internals.createGamePromise;
    const debug = await runner.debug();
    expect(await runner.debug()).toBe(debug);
    await expect(runner.parityControl()).resolves.toBeNull();
    await runner.parityControl();
    expect([first.debug, first.parity].map((asked) => asked.mock.calls.length)).toEqual([1, 1]);

    // A renewed canvas makes a new game, which is asked again.
    internals.startSurface({ ...surface, offscreen: {} as OffscreenCanvas }, transport);
    await internals.createGamePromise;
    await runner.debug();
    expect(second.debug).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("asks a game again for tools it failed to give", async () => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    const game = {
      ...bareGame(),
      debug: vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue({ label: "debug" }),
      parity: vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(null),
    };
    createGame.mockResolvedValueOnce(game as unknown as GameInstance);
    internals.startSurface(surface, transport);
    await internals.createGamePromise;
    await expect(runner.debug()).rejects.toThrow("busy");
    await expect(runner.parityControl()).rejects.toThrow("busy");
    const debug = await runner.debug();
    expect(debug).toEqual({ label: "debug" });
    await expect(runner.parityControl()).resolves.toBeNull();
    // Kept once given.
    expect(await runner.debug()).toBe(debug);
    expect([game.debug, game.parity].map((asked) => asked.mock.calls.length)).toEqual([2, 2]);
    runner.dispose();
  });
});

/** The game's exports that ask for a board, each with its number last. */
const BOARD_REQUESTS = new Set([
  "newReplay",
  "loadMovePlanner",
  "loadMapPreview",
  "leaveMatchBoard",
  "loadMatchMap",
  "loadLiveMatch",
  "loadLesson",
  "returnLesson",
  "openEditor",
  "openBlankEditor",
]);

/**
 * A runner on a game made of `exports`, which hears what the worker says of
 * its boards through the callback it gave the game. Unless `ready` is false,
 * the game is ready; otherwise it is once the test calls `ready`.
 */
async function boardFixture<Exports extends Record<string, ReturnType<typeof vi.fn>>>(
  exports: Exports,
  { ready: isReady = true } = {},
) {
  const { runner, internals, createGame, surface, transport } = surfaceFixture();
  const game = { ...bareGame(), ...exports };
  let made!: (game: GameInstance) => void;
  let unmade!: (error: Error) => void;
  createGame.mockReturnValue(
    new Promise((resolve, reject) => {
      made = resolve;
      unmade = reject;
    }),
  );
  internals.startSurface(surface, transport);
  /** The engine is made ready. */
  const ready = async () => {
    made(game as unknown as GameInstance);
    await internals.createGamePromise;
  };
  /** The engine could not be made. */
  const fail = async (error: Error) => {
    unmade(error);
    await internals.createGamePromise!.catch(() => {});
  };
  if (isReady) await ready();
  // The newest game's: a renewed canvas makes another.
  const deliver = (news: BoardNews) =>
    (createGame.mock.calls.at(-1)![4]! as unknown as (news: BoardNews) => void)(news);
  /** Every call the engine was sent, by export, in order. */
  const calls = () =>
    Object.entries(exports)
      .flatMap(([name, exported]) =>
        exported.mock.calls.map((args, index) => ({
          name,
          args,
          order: exported.mock.invocationCallOrder[index]!,
        })),
      )
      .sort((a, b) => a.order - b.order)
      .map(({ name, args }) => ({ name, args }));
  /** The numbers of the boards asked of the engine, in order. */
  const sent = () =>
    calls()
      .filter(({ name }) => BOARD_REQUESTS.has(name))
      .map(({ args }) => args.at(-1) as number);
  const lastSent = () => sent().at(-1)!;
  /** The engine says `events` of the board numbered `board`. */
  const hear = (board: number, events: GameEvent[]) => deliver({ board, events });
  /** The engine took the board numbered `ticket`. */
  const takes = (ticket = lastSent()) => deliver({ asked: ticket });
  /** The board numbered `ticket` (the last sent) is taken and opens. */
  const opens = (keepView = false, ticket = lastSent()) => {
    takes(ticket);
    hear(ticket, [{ type: "BoardOpened", generation: ticket, keepView }]);
  };
  /** The board numbered `ticket` is taken and fails. */
  const fails = (reason = "no map", ticket = lastSent()) => {
    takes(ticket);
    hear(ticket, [{ type: "BoardFailed", generation: ticket, reason }]);
  };
  const crashes = () => deliver({ crashed: { message: "no such tile" } });
  return {
    runner,
    game: exports,
    calls,
    sent,
    lastSent,
    hear,
    takes,
    opens,
    fails,
    ready,
    fail,
    crashes,
  };
}

/** An export of the game that settles at once. */
const settles = () => vi.fn().mockResolvedValue(undefined);

/** An export of the game that settles when the test says, or is refused. */
function waits() {
  let settle!: () => void;
  let refuse!: (error: Error) => void;
  const settled = new Promise<void>((done, fail) => {
    settle = done;
    refuse = fail;
  });
  return { settled, settle, refuse };
}

/** Whether `promise` has settled, after what was already due has run. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  return settled;
}

/** How a board ended, once it has, or "open" while it has not. */
async function ended(board: BoardHandle): Promise<BoardOutcome["kind"] | "open"> {
  return (await isSettled(board.outcome)) ? (await board.outcome).kind : "open";
}

const map = {} as AwbrnMapDocument;
const roster = { players: [] } as unknown as Parameters<
  ReturnType<typeof useGameStore.getState>["actions"]["setPlayerRoster"]
>[0];
const day = (day: number) => ({ type: "NewDay", day }) as GameEvent;
const boardView: GameEvent = {
  type: "BoardView",
  scale: 2,
  fitScale: 0.71,
  maxScale: 4,
  touchFloorScale: 2.5,
  wholeMap: false,
  scaledBy: "board",
  view: { x: 4.5, y: 4.67, width: 12, height: 20 },
  map: { width: 20, height: 20 },
};
const move = (dayOf: number) =>
  ({ post: { turn: { day: dayOf } }, events: [] }) as unknown as ObservedTransition;

/** Every export a match page and an archive page ask of the game. */
const matchExports = () => ({
  applyLiveTransition: settles(),
  reviewEnter: settles(),
  reviewShow: settles(),
  reviewExit: settles(),
  leaveMatchBoard: settles(),
  loadLiveMatch: settles(),
  loadMatchMap: settles(),
  loadMapPreview: settles(),
  newReplay: settles(),
  openEditor: settles(),
  editorCommand: settles(),
  readEditorDocument: vi.fn().mockResolvedValue({}),
  zoomStep: settles(),
  nameTarget: settles(),
});

describe("GameRunner board requests", () => {
  it("numbers each board, settles it as the engine takes it, and says it opened", async () => {
    const { runner, game, opens } = await boardFixture(matchExports());
    const board = runner.loadMapPreview(7);
    expect(game.loadMapPreview).toHaveBeenCalledExactlyOnceWith(7, board.ticket);
    await expect(board.accepted).resolves.toBe(true);
    expect(await ended(board)).toBe("open");
    opens();
    expect(await board.outcome).toEqual({ kind: "opened" });
    runner.dispose();
  });

  it("sends the page's calls in the order it made them, while the engine is made ready", async () => {
    const { runner, calls, ready } = await boardFixture(matchExports(), { ready: false });
    const page: MatchBoardKey = { matchId: "m1" };
    runner.claimBoard(page);
    const board = runner.loadLiveMatch(page, map, [], {}, 3);
    void runner.applyLiveTransition(page, 4, move(4));
    void runner.enterBoardReview(page, board.ticket);
    void runner.applyReviewState(page, board.ticket, move(2), { x: 1, y: 2 });
    void runner.zoomStep(1);
    void runner.nameTarget({ x: 1, y: 2 }, false);
    void runner.exitBoardReview(page, board.ticket);
    expect(calls()).toEqual([]);
    await ready();
    // The claim's way out of the last board is dropped unsent: the page's
    // own board, asked for after it, puts that board away.
    expect(calls().map(({ name }) => name)).toEqual([
      "loadLiveMatch",
      "applyLiveTransition",
      "reviewEnter",
      "reviewShow",
      "zoomStep",
      "nameTarget",
      "reviewExit",
    ]);
    // Each step of the reading names the page's board: the live one.
    const argsOf = (asked: string) => calls().find(({ name }) => name === asked)!.args;
    expect(argsOf("reviewEnter")).toEqual([board.ticket]);
    expect(argsOf("reviewShow")).toEqual([board.ticket, move(2), { x: 1, y: 2 }]);
    expect(argsOf("nameTarget")).toEqual([{ x: 1, y: 2 }, false]);
    expect(argsOf("loadLiveMatch")).toEqual([map, [], {}, "m1", 3, false, board.ticket]);
    runner.dispose();
  });

  it("names the page's own board on a step of its reading, not a board asked for after it", async () => {
    const { runner, game } = await boardFixture(matchExports());
    const page: MatchBoardKey = { matchId: "m1" };
    runner.claimBoard(page);
    const board = runner.loadLiveMatch(page, map, [], {}, 3);
    // A preview asked for by no page's claim takes a number after the page's.
    const preview = runner.loadMapPreview(7);
    await runner.enterBoardReview(page, board.ticket);
    expect(preview.ticket).toBeGreaterThan(board.ticket);
    // So the engine, which has the preview as the board asked for last,
    // refuses the step rather than reading the preview.
    expect(game.reviewEnter).toHaveBeenCalledExactlyOnceWith(board.ticket);
    runner.dispose();
  });

  it("sends a page's live moves with their number and match, holding none back", async () => {
    const { runner, game } = await boardFixture(matchExports());
    const page: MatchBoardKey = { matchId: "m1" };
    const other: MatchBoardKey = { matchId: "m0" };
    const gone: MatchBoardKey = { matchId: "m2" };
    runner.claimBoard(gone);
    runner.claimBoard(page);
    // Before the board is asked for, and from a page that holds no claim:
    // the engine holds each by match, viewer and number, for its board alone.
    await runner.applyLiveTransition(page, 1, move(1));
    await runner.applyLiveTransition(other, 9, move(9));
    // A page whose place another took sends none: its board is not coming.
    await runner.applyLiveTransition(gone, 7, move(7));
    runner.loadLiveMatch(page, map, [], {}, 0);
    await runner.applyLiveTransition(page, 2, move(2));
    expect(game.applyLiveTransition.mock.calls).toEqual([
      ["m1", 1, move(1)],
      ["m0", 9, move(9)],
      ["m1", 2, move(2)],
    ]);
    runner.dispose();
  });

  it("reads a file in the board's place, and sends what came after once it is read", async () => {
    const { runner, calls } = await boardFixture(matchExports());
    let read!: (buffer: ArrayBuffer) => void;
    const file = new File([], "a.zip");
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => (read = resolve)));
    const board = runner.loadReplay(file);
    void runner.zoomStep(1);
    await Promise.resolve();
    expect(calls()).toEqual([]);
    read(new Uint8Array([7]).buffer);
    await isSettled(board.accepted);
    expect(calls().map(({ name, args }) => [name, args.at(-1)])).toEqual([
      ["newReplay", board.ticket],
      ["zoomStep", undefined],
    ]);
    expect(calls()[0]!.args[0]).toEqual(new Uint8Array([7]));
    runner.dispose();
  });
});

/**
 * Each thing a board asked for can meet, at each point on its way: before
 * it is sent, while the engine is taking it, and once it has. Whatever
 * happens, the request alone hears how its board ended, nothing of a board
 * the page let go of reaches the store, and the next board is heard.
 */
describe("GameRunner board request interleavings", () => {
  type Phase = "before send" | "during await" | "after accept";
  type Happening = "superseded" | "refused" | "failed" | "page changed" | "not ready";
  interface Row {
    phase: Phase;
    happening: Happening;
    /** How the board ended. */
    outcome: BoardOutcome["kind"];
    /** Whether the engine took it, or refused it (`"rejects"`). */
    accepted: boolean | "rejects";
  }
  const rows: Row[] = [
    { phase: "before send", happening: "superseded", outcome: "superseded", accepted: false },
    { phase: "before send", happening: "refused", outcome: "refused", accepted: "rejects" },
    // A file that cannot be read fails before it is sent.
    { phase: "before send", happening: "failed", outcome: "refused", accepted: "rejects" },
    { phase: "before send", happening: "page changed", outcome: "superseded", accepted: false },
    { phase: "before send", happening: "not ready", outcome: "refused", accepted: "rejects" },
    // Taken by the engine, but superseded before the page heard so.
    { phase: "during await", happening: "superseded", outcome: "superseded", accepted: false },
    { phase: "during await", happening: "refused", outcome: "refused", accepted: "rejects" },
    // Calls and events cross the worker apart: a failure can come first.
    { phase: "during await", happening: "failed", outcome: "failed", accepted: true },
    { phase: "during await", happening: "page changed", outcome: "superseded", accepted: false },
    // A renewed canvas ends the worker the board was sent to.
    { phase: "during await", happening: "not ready", outcome: "superseded", accepted: false },
    { phase: "after accept", happening: "superseded", outcome: "superseded", accepted: true },
    { phase: "after accept", happening: "failed", outcome: "failed", accepted: true },
    { phase: "after accept", happening: "page changed", outcome: "superseded", accepted: true },
    { phase: "after accept", happening: "not ready", outcome: "superseded", accepted: true },
  ];
  // Taken is past refusing: the engine refuses only as it is asked.

  it.each(rows)("$phase, $happening: ends $outcome", async (row) => {
    const exports = matchExports();
    const engineTakes = waits();
    if (row.phase === "during await") {
      exports.loadLiveMatch.mockReturnValueOnce(engineTakes.settled);
    } else if (row.happening === "refused") {
      exports.loadLiveMatch.mockReset().mockRejectedValue(new Error("not a map"));
    }
    const fixture = await boardFixture(exports, { ready: row.phase !== "before send" });
    const { runner, game, hear, takes, opens, fails, ready, sent } = fixture;
    const page: MatchBoardKey = { matchId: "m1" };
    const next: MatchBoardKey = { matchId: "m2" };
    runner.claimBoard(page);
    const asked = (): BoardHandle => {
      if (row.happening === "failed" && row.phase === "before send") {
        const file = new File([], "a.zip");
        vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("unreadable"));
        return runner.loadReplay(file);
      }
      return runner.loadLiveMatch(page, map, [], {}, 0);
    };
    const board = asked();
    if (row.phase === "after accept") {
      await board.accepted;
      takes(board.ticket);
    }
    // What the board says before it opens or ends, and what a board the page
    // let go of says, stays off the store from the moment it is let go of.
    useGameStore.getState().actions.setPlayerRoster(roster);
    let later: BoardHandle | null = null;
    switch (row.happening) {
      case "superseded":
        later = runner.loadMapPreview(7);
        if (row.phase !== "before send") takes(later.ticket);
        break;
      case "refused":
        break;
      case "failed":
        if (row.phase !== "before send") fails("no map", board.ticket);
        break;
      case "page changed":
        runner.claimBoard(next);
        if (row.phase !== "before send") takes(sent().at(-1));
        // The board of the page let go of, said late, is not the next page's.
        hear(board.ticket, [day(9), boardView]);
        expect(useGameStore.getState()).toMatchObject({ currentDay: 1, boardView: null });
        break;
      case "not ready":
        if (row.phase === "before send") {
          await fixture.fail(new Error("no engine"));
        } else {
          // A renewed canvas: a new worker, which the next board goes to.
          const internals = runner as unknown as {
            createGamePromise: Promise<unknown> | undefined;
            startSurface(surface: unknown, transport: unknown): void;
            getWorker(): { createGame: ReturnType<typeof vi.fn> };
          };
          const replacement = matchExports();
          internals.getWorker().createGame.mockResolvedValueOnce({ ...bareGame(), ...replacement });
          const { surface, transport } = surfaceFixture();
          internals.startSurface(surface, transport);
          later = runner.loadMapPreview(7);
          await internals.createGamePromise;
          // The board goes to the new engine alone, once it is ready, and
          // before it says a word of it.
          expect(replacement.loadMapPreview).toHaveBeenCalledExactlyOnceWith(7, later.ticket);
          expect(game.loadMapPreview).not.toHaveBeenCalled();
          takes(later.ticket);
        }
        break;
    }
    if (row.phase === "before send" && row.happening !== "not ready") await ready();
    if (row.phase === "during await") {
      if (row.happening === "not ready") {
        // The ended worker never answers.
      } else if (row.happening === "refused") {
        // Nothing has ended while the engine is still asked.
        expect(await isSettled(board.accepted)).toBe(false);
        expect(await ended(board)).toBe("open");
        engineTakes.refuse(new Error("not a map"));
      } else engineTakes.settle();
    }

    if (row.accepted === "rejects") await expect(board.accepted).rejects.toThrow();
    else await expect(board.accepted).resolves.toBe(row.accepted);
    const outcome = await board.outcome;
    expect(outcome.kind).toBe(row.outcome);
    if (outcome.kind === "failed") expect(outcome.reason).toBe("no map");

    // The store holds no word of why, for any page to read.
    expect(useGameStore.getState()).not.toHaveProperty("boardFailure");
    if (row.happening === "failed" && row.phase !== "before send") {
      expect(useGameStore.getState().playerRoster).toBeNull();
    }
    // A board superseded before it was sent never reached the engine.
    if (row.phase === "before send" && row.happening === "superseded") {
      expect(game.loadLiveMatch).not.toHaveBeenCalled();
    }
    if (row.happening === "page changed" && row.phase === "before send") {
      expect(game.loadLiveMatch).not.toHaveBeenCalled();
    }
    // The next board is heard.
    if (row.happening !== "not ready" || row.phase !== "before send") {
      const after = runner.loadMapPreview(8);
      opens(false, after.ticket);
      hear(after.ticket, [day(5)]);
      expect(await after.outcome).toEqual({ kind: "opened" });
      expect(useGameStore.getState().currentDay).toBe(5);
    }
    runner.dispose();
  });
});

/**
 * The findings from #462's review and ours, each as the case it describes.
 * Each passes by construction: the page holds nothing the case could
 * mislead.
 */
describe("GameRunner board request findings", () => {
  it("hears the board on screen open while one asked for after it is read, and refused (CR 4815551133)", async () => {
    const { runner, hear, opens } = await boardFixture(matchExports());
    const first = runner.loadReplay(new Uint8Array([1]));
    let refuseRead!: (error: Error) => void;
    const file = new File([], "b.zip");
    vi.spyOn(file, "arrayBuffer").mockReturnValue(
      new Promise((_, reject) => (refuseRead = reject)),
    );
    const second = runner.loadReplay(file);
    // The first opens while the second is still read on the page: nothing
    // of it was sent, so nothing of the first is held back.
    opens(false, first.ticket);
    hear(first.ticket, [day(4)]);
    expect(useGameStore.getState().currentDay).toBe(4);
    expect(await first.outcome).toEqual({ kind: "opened" });
    refuseRead(new Error("unreadable"));
    await expect(second.accepted).rejects.toThrow("unreadable");
    expect((await second.outcome).kind).toBe("refused");
    hear(first.ticket, [day(5)]);
    expect(useGameStore.getState().currentDay).toBe(5);
    runner.dispose();
  });

  it("sends no board for a page another claimed while the engine was made ready (CR 4815551138)", async () => {
    const { runner, game, ready } = await boardFixture(matchExports(), { ready: false });
    const first: MatchBoardKey = { matchId: "a" };
    const second: MatchBoardKey = { matchId: "b" };
    runner.claimBoard(first);
    const asked = runner.loadLiveMatch(first, map, [], {}, 0);
    runner.claimBoard(second);
    // Asked again after it was let go of, as an effect late to cancel.
    const late = runner.loadLiveMatch(first, map, [], {}, 0);
    await ready();
    expect(game.loadLiveMatch).not.toHaveBeenCalled();
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    expect([await asked.accepted, await late.accepted]).toEqual([false, false]);
    expect([(await asked.outcome).kind, (await late.outcome).kind]).toEqual([
      "superseded",
      "superseded",
    ]);
    runner.dispose();
  });

  it("gives an earlier request of the page no moves of a later one: the page holds none (CR 4815551146, 4815952318)", async () => {
    const exports = matchExports();
    const refused = waits();
    exports.loadLiveMatch
      .mockReturnValueOnce(Promise.resolve())
      .mockReturnValueOnce(refused.settled);
    const { runner, game } = await boardFixture(exports);
    const page: MatchBoardKey = { matchId: "m1" };
    const first = runner.loadLiveMatch(page, map, [], {}, 3);
    await runner.applyLiveTransition(page, 4, move(4));
    const again = runner.loadLiveMatch(page, map, [], {}, 3, true);
    await runner.applyLiveTransition(page, 5, move(5));
    refused.refuse(new Error("bad map"));
    await expect(again.accepted).rejects.toThrow("bad map");
    await first.accepted;
    // Every move went to the engine as it came, numbered: the engine plays
    // each on whichever of the match's boards stands at the one before.
    expect(game.applyLiveTransition.mock.calls.map((call) => call[1])).toEqual([4, 5]);
    runner.dispose();
  });

  it("tells a previous match's late failure to that match's request alone (CR 4815551152, 4816588206)", async () => {
    const { runner, hear, takes, opens } = await boardFixture(matchExports());
    const previous = runner.loadReplay(new Uint8Array([1]));
    takes(previous.ticket);
    const page: MatchBoardKey = { matchId: "next", isArchive: true };
    runner.claimBoard(page);
    const archive = runner.loadReplay(new Uint8Array([2]));
    // The previous archive's failure comes late, said before the claim.
    hear(previous.ticket, [{ type: "BoardFailed", generation: previous.ticket, reason: "theirs" }]);
    takes(archive.ticket);
    expect((await previous.outcome).kind).toBe("superseded");
    opens(false, archive.ticket);
    expect(await archive.outcome).toEqual({ kind: "opened" });
    runner.dispose();
  });

  it("tells a live board that fails after it opened to its own request, and forgets what it said", async () => {
    const { runner, hear, opens } = await boardFixture(matchExports());
    const page: MatchBoardKey = { matchId: "m1" };
    const board = runner.loadLiveMatch(page, map, [], {}, 0);
    opens();
    expect(await board.outcome).toEqual({ kind: "opened" });
    hear(board.ticket, [{ type: "PlayerRosterUpdated", ...roster } as GameEvent]);
    expect(useGameStore.getState().playerRoster).not.toBeNull();
    expect(await isSettled(board.broken)).toBe(false);
    // The match's position could not be set up on the board as it was built.
    hear(board.ticket, [{ type: "BoardFailed", generation: board.ticket, reason: "no seat" }]);
    expect(await board.broken).toBe("no seat");
    expect(useGameStore.getState().playerRoster).toBeNull();
    runner.dispose();
  });

  it("tells no board that opened of a failure once another is taken", async () => {
    const { runner, hear, opens, takes } = await boardFixture(matchExports());
    const page: MatchBoardKey = { matchId: "m1" };
    const first = runner.loadLiveMatch(page, map, [], {}, 0);
    opens();
    const next = runner.loadLiveMatch(page, map, [], {}, 1);
    takes(next.ticket);
    useGameStore.getState().actions.setPlayerRoster(roster);
    // Late, and of the board the engine has let go of: what is shown now is
    // the next board's, and stays.
    hear(first.ticket, [{ type: "BoardFailed", generation: first.ticket, reason: "late" }]);
    expect(await isSettled(first.broken)).toBe(false);
    expect(useGameStore.getState().playerRoster).toBe(roster);
    // The board after it fails to load: its outcome says so, not `broken`.
    hear(next.ticket, [{ type: "BoardFailed", generation: next.ticket, reason: "no map" }]);
    expect(await next.outcome).toEqual({ kind: "failed", reason: "no map" });
    expect(await isSettled(next.broken)).toBe(false);
    runner.dispose();
  });

  it("gives each board that cannot break a way of breaking of its own, which nothing else waits on", async () => {
    const { runner } = await boardFixture(matchExports());
    const gone: MatchBoardKey = { matchId: "gone" };
    runner.claimBoard(gone);
    runner.claimBoard({ matchId: "next" });
    // A page whose place another took asks for nothing.
    const retired = [
      runner.loadLiveMatch(gone, map, [], {}, 0),
      runner.loadLiveMatch(gone, map, [], {}, 1),
    ];
    expect(retired[0]!.broken).not.toBe(retired[1]!.broken);
    runner.dispose();
    const refused = [runner.loadMapPreview(1), runner.loadMapPreview(2)];
    expect(refused[0]!.broken).not.toBe(refused[1]!.broken);
    expect(refused[0]!.broken).not.toBe(retired[0]!.broken);
  });

  it("enables no log of the next archive against the last one's position (CR 4816588215)", async () => {
    const { runner, hear, lastSent } = await boardFixture(matchExports());
    runner.claimBoard({ matchId: "a", isArchive: true });
    const last = runner.loadReplay(new Uint8Array([1]));
    hear(last.ticket, [
      { type: "BoardOpened", generation: last.ticket, keepView: false },
      { type: "ReplayPositionChanged", index: 3, total: 9 } as GameEvent,
    ]);
    expect(useGameStore.getState().replayPosition).not.toBeNull();
    runner.claimBoard({ matchId: "b", isArchive: true });
    expect(useGameStore.getState().replayPosition).toBeNull();
    hear(last.ticket, [{ type: "ReplayPositionChanged", index: 4, total: 9 } as GameEvent]);
    expect(useGameStore.getState().replayPosition).toBeNull();
    expect(lastSent()).toBeGreaterThan(last.ticket);
    runner.dispose();
  });

  it("hears nothing more of an archive closed while it plays", async () => {
    const { runner, game, hear } = await boardFixture(matchExports());
    const board = runner.loadReplay(new Uint8Array([1]));
    const plays = [
      { type: "PlayerRosterUpdated", ...roster } as GameEvent,
      { type: "ReplayPositionChanged", index: 4, total: 9, playing: true } as GameEvent,
    ];
    hear(board.ticket, [
      { type: "BoardOpened", generation: board.ticket, keepView: false },
      ...plays,
    ]);
    expect(useGameStore.getState().playerRoster).not.toBeNull();

    runner.leaveBoard();
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    // What it played before the engine put it away was still on its way.
    hear(board.ticket, plays);
    expect(useGameStore.getState().playerRoster).toBeNull();
    expect(useGameStore.getState().replayPosition).toBeNull();

    const next = runner.loadReplay(new Uint8Array([2]));
    hear(next.ticket, [
      { type: "BoardOpened", generation: next.ticket, keepView: false },
      ...plays,
    ]);
    expect(useGameStore.getState().playerRoster).not.toBeNull();
    runner.dispose();
  });

  it("puts the archive page's board in place of the live page's, and the live page's in place of the archive's", async () => {
    const { runner, game, hear } = await boardFixture(matchExports());
    const live: MatchBoardKey = { matchId: "m1" };
    const archive: MatchBoardKey = { matchId: "m1", isArchive: true };
    runner.claimBoard(live);
    const board = runner.loadLiveMatch(live, map, [], {}, 0);
    hear(board.ticket, [{ type: "BoardOpened", generation: board.ticket, keepView: false }]);
    useGameStore.getState().actions.setPlayerRoster(roster);
    runner.claimBoard(archive);
    expect(useGameStore.getState().playerRoster).toBeNull();
    expect(game.leaveMatchBoard).toHaveBeenCalledTimes(2);
    // A step of a reading the live page still sends is not the archive's.
    await runner.enterBoardReview(live, board.ticket);
    expect(game.reviewEnter).not.toHaveBeenCalled();
    runner.claimBoard({ matchId: "m1" });
    expect(game.leaveMatchBoard).toHaveBeenCalledTimes(3);
    runner.dispose();
  });

  it("keeps the same match's board for a page that takes another's place", async () => {
    const { runner, game } = await boardFixture(matchExports());
    runner.claimBoard({ matchId: "m1" });
    useGameStore.getState().actions.setPlayerRoster(roster);
    runner.claimBoard({ matchId: "m1" });
    expect(useGameStore.getState().playerRoster).toBe(roster);
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("forgets no failure on asking: each request says its own, even refused twice (r1 SHOULD-1, SHOULD-2)", async () => {
    const exports = matchExports();
    exports.loadMapPreview
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("one"))
      .mockRejectedValueOnce(new Error("two"));
    const { runner, hear, fails } = await boardFixture(exports);
    const shown = runner.loadMapPreview(1);
    fails("no map", shown.ticket);
    const refusedOnce = runner.loadMapPreview(2);
    const refusedTwice = runner.loadMapPreview(3);
    await expect(refusedOnce.accepted).rejects.toThrow("one");
    await expect(refusedTwice.accepted).rejects.toThrow("two");
    expect(await shown.outcome).toEqual({ kind: "failed", reason: "no map" });
    // The board on screen is still heard: nothing was held back from it.
    hear(shown.ticket, [day(6)]);
    expect(useGameStore.getState().currentDay).toBe(6);
    runner.dispose();
  });

  it("forgets what the last board left as the next opens, and nothing before", async () => {
    const { runner, hear, opens, takes } = await boardFixture(matchExports());
    const first = runner.loadMapPreview(1);
    opens(false, first.ticket);
    hear(first.ticket, [day(4)]);
    const second = runner.loadMapPreview(2);
    takes(second.ticket);
    // Taken, not yet open: the board on screen stays as it was.
    expect(useGameStore.getState().currentDay).toBe(4);
    opens(false, second.ticket);
    expect(useGameStore.getState().currentDay).toBe(1);
    runner.dispose();
  });

  it("names the editor board a command is for, and the board a save reads (CR 4815551118, 4815952314)", async () => {
    const { runner, game } = await boardFixture(matchExports());
    const editor = runner.openEditor(map);
    await runner.sendEditorCommand({ type: "undo" }, editor.ticket);
    await runner.readEditorDocument("a", "b", editor.ticket);
    expect(game.editorCommand).toHaveBeenCalledWith({ type: "undo" }, editor.ticket);
    expect(game.readEditorDocument).toHaveBeenCalledWith("a", "b", editor.ticket);
    runner.dispose();
  });

  it("refuses what is asked after the engine could not be made, rather than holding it (CR 4819154949)", async () => {
    const { runner, game, fail } = await boardFixture(matchExports(), { ready: false });
    await fail(new Error("no engine"));
    // Try again on a page whose first board the failure refused.
    const board = runner.loadMapPreview(7);
    const command = runner.sendEditorCommand({ type: "undo" }, board.ticket);
    command.catch(() => {});
    let outcome: BoardOutcome | undefined;
    void board.outcome.then((ended) => (outcome = ended));
    await settledMail();
    expect(outcome).toMatchObject({ kind: "refused", error: new Error("no engine") });
    await expect(board.accepted).rejects.toThrow("no engine");
    await expect(command).rejects.toThrow("no engine");
    expect(game.loadMapPreview).not.toHaveBeenCalled();
    runner.dispose();
  });

  it("refuses what is asked when the engine's worker cannot be started at all (CR 4819784494)", async () => {
    const { runner, internals, surface, transport } = surfaceFixture();
    vi.spyOn(internals, "getWorker").mockImplementation(() => {
      throw new Error("no module workers");
    });
    // Asked for before the canvas came, and after.
    const before = runner.loadMapPreview(7);
    internals.startSurface(surface, transport);
    await settledMail();
    const after = runner.loadMapPreview(8);
    const command = runner.sendEditorCommand({ type: "undo" }, after.ticket);
    command.catch(() => {});
    for (const board of [after, before]) {
      expect(await isSettled(board.outcome)).toBe(true);
      expect(await board.outcome).toMatchObject({ kind: "refused" });
      await expect(board.accepted).rejects.toThrow("no module workers");
    }
    await expect(command).rejects.toThrow("no module workers");
    runner.dispose();
  });

  it("sends no board of a page the same match's next page took the place of (CR 4819784489)", async () => {
    const { runner, game, ready } = await boardFixture(matchExports(), { ready: false });
    const first: MatchBoardKey = { matchId: "m1" };
    const second: MatchBoardKey = { matchId: "m1" };
    runner.claimBoard(first);
    const asked = runner.loadLiveMatch(first, map, [], {}, 3);
    runner.claimBoard(second);
    await ready();
    expect(game.loadLiveMatch).not.toHaveBeenCalled();
    expect(await asked.accepted).toBe(false);
    expect((await asked.outcome).kind).toBe("superseded");
    // The page's own board, when its connection sends it, is sent.
    const own = runner.loadLiveMatch(second, map, [], {}, 5);
    await expect(own.accepted).resolves.toBe(true);
    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    expect(game.loadLiveMatch.mock.calls[0]!.slice(3, 5)).toEqual(["m1", 5]);
    runner.dispose();
  });

  it("sends no archive of a page that left while the engine was made ready (CR 4820417294)", async () => {
    const { runner, game, ready } = await boardFixture(matchExports(), { ready: false });
    let canceled = false;
    const left = runner.loadReplay(new Uint8Array([1]), () => !canceled);
    // The page goes to one that claims no board, such as a match's lobby.
    canceled = true;
    await ready();
    expect(game.newReplay).not.toHaveBeenCalled();
    expect(await left.accepted).toBe(false);
    expect((await left.outcome).kind).toBe("superseded");
    // A page still there has its archive sent.
    const own = runner.loadReplay(new Uint8Array([2]), () => true);
    await expect(own.accepted).resolves.toBe(true);
    expect(game.newReplay).toHaveBeenCalledExactlyOnceWith(new Uint8Array([2]), own.ticket);
    runner.dispose();
  });
});

/** A match page's session over `runner`, bound to a socket that is open. */
function pageSession(runner: GameRunner, matchId = "m1") {
  const session = new MatchSession(runner, { matchId }, { players: [], isFogged: false });
  session.bind({ send: () => true, closeMenus: () => {}, announce: () => {}, sayReview: () => {} });
  session.claim();
  session.setSocket("connected", null);
  return session;
}

/** A seat's board at day `day`, as the socket sends it. */
const seatBoard = (day: number) =>
  ({
    turn: { day },
    players: [{ id: "0", status: "active", power_state: { type: "none" } }],
    units: [],
    board: { tiles: [] },
    settings: { fog: false },
  }) as unknown as Observation;

/** The board a connection opens on, after the action numbered `index`. */
const boardFrame = (index: number): MatchWebSocketMessage =>
  ({
    type: "initialBoard",
    mapId: "map",
    revision: 1,
    map,
    gameState: {
      viewerSlotIndex: 0,
      latestIndex: index,
      day: 1,
      activePlayerSlot: 0,
      phase: "PlayerTurn",
      players: [],
      observation: seatBoard(1),
    },
  }) as MatchWebSocketMessage;

/** The action numbered `index`, as the socket sends it. */
const actionFrame = (index: number): MatchWebSocketMessage =>
  ({
    type: "playerUpdate",
    index,
    boundary: { day: 1, actingSlot: 0, activeSlot: 0 },
    activePlayerSlot: 0,
    phase: "PlayerTurn",
    players: [],
    transition: { post: seatBoard(1), events: [] },
  }) as MatchWebSocketMessage;

/** The engine's calls, read as the board and the moves they put on it. */
function engineOrder(calls: { name: string; args: unknown[] }[]): string[] {
  return calls.flatMap(({ name, args }) => {
    switch (name) {
      case "leaveMatchBoard":
        return [`leave#${String(args[0])}`];
      case "loadLiveMatch":
        return [`live:${String(args[4])}#${String(args[6])}${args[5] ? " kept" : ""}`];
      case "applyLiveTransition":
        return [`move:${String(args[1])}`];
      case "reviewExit":
        return [`exit#${String(args[0])}`];
      default:
        return [name];
    }
  });
}

describe("GameRunner with a match session", () => {
  // The session asks for each board as its frame comes, so the engine has
  // the board before any action the same socket sent after it, whatever the
  // page's effects do meanwhile.
  it.each([{ isReady: true }, { isReady: false }])(
    "asks for the board before the action after it on first connect (engine ready: $isReady)",
    async ({ isReady }) => {
      const { runner, calls, ready } = await boardFixture(matchExports(), { ready: isReady });
      const session = pageSession(runner);
      session.receive(boardFrame(3));
      session.receive(actionFrame(4));
      session.receive(actionFrame(5));
      if (!isReady) await ready();
      await settledMail();
      // Unready, the board put away is never sent: the board asked for after
      // it takes its place in the mailbox.
      expect(engineOrder(calls())).toEqual([
        ...(isReady ? ["leave#1"] : []),
        "live:3#2",
        "move:4",
        "move:5",
      ]);
      runner.dispose();
    },
  );

  it("asks for a reconnect's board before the action after it, and again on a second", async () => {
    const { runner, calls, opens } = await boardFixture(matchExports());
    const session = pageSession(runner);
    session.receive(boardFrame(3));
    session.receive(actionFrame(4));
    await settledMail();
    opens();
    await settledMail();

    // A reconnect, with the action the host owed the viewer right behind.
    session.setSocket("disconnected", null);
    session.setSocket("connected", null);
    session.receive(boardFrame(7));
    session.receive(actionFrame(8));
    // And another before anything settles.
    session.setSocket("disconnected", null);
    session.setSocket("connected", null);
    session.receive(boardFrame(9));
    session.receive(actionFrame(10));
    await settledMail();
    expect(engineOrder(calls())).toEqual([
      "leave#1",
      "live:3#2",
      "move:4",
      "live:7#3 kept",
      "move:8",
      "live:9#4 kept",
      "move:10",
    ]);
    runner.dispose();
  });

  it("offers no reading before the first board, so a key pressed then says nothing false", async () => {
    const { runner, game, calls, opens } = await boardFixture(matchExports());
    const session = pageSession(runner);
    // The socket is open, and the host has sent nothing yet.
    session.step("action", -1);
    session.receive(boardFrame(3));
    await settledMail();
    expect(engineOrder(calls())).toEqual(["leave#1", "live:3#2"]);
    expect(session.getState().reviewError).toBeNull();
    expect(session.getState().review.phase).toBe("live");

    // Once the engine takes it, a step reads the board asked for.
    opens();
    await settledMail();
    session.receive({ type: "connected", slotIndex: 0 } as MatchWebSocketMessage);
    session.receive({
      type: "reviewOutline",
      boundaries: [0, 1, 2, 3].map(() => ({ day: 1, actingSlot: 0, activeSlot: 0 })),
    } as MatchWebSocketMessage);
    session.step("action", -1);
    await settledMail();
    expect(engineOrder(calls())).toEqual(["leave#1", "live:3#2", "reviewEnter"]);
    expect(game.reviewEnter).toHaveBeenCalledWith(2);
    runner.dispose();
  });

  it("says nothing false of a drop and a reconnect while the engine is made ready (CR 4819154971)", async () => {
    const exports = matchExports();
    // The engine refuses a step for a board it was never asked for.
    exports.reviewExit.mockRejectedValue(new Error("not the board asked for"));
    const { runner, calls, ready } = await boardFixture(exports, { ready: false });
    const session = pageSession(runner);
    session.receive(boardFrame(3));
    session.setSocket("disconnected", null);
    session.setSocket("connected", null);
    session.receive(boardFrame(5));
    await ready();
    await settledMail();
    expect(session.getState().reviewError).toBeNull();
    // The first frame's board, unsent, gave its place to the reconnect's.
    expect(engineOrder(calls())).toEqual(["live:5#3"]);
    runner.dispose();
  });

  it("asks nothing more for a board a later frame replaced, however late its word", async () => {
    const { runner, calls, fails, takes } = await boardFixture(matchExports());
    const session = pageSession(runner);
    session.receive(boardFrame(5));
    session.receive(boardFrame(7));
    session.receive(actionFrame(8));
    await settledMail();
    // The engine's word on the first board comes after all of it.
    takes(2);
    fails("late", 2);
    await settledMail();
    expect(engineOrder(calls())).toEqual(["leave#1", "live:5#2", "live:7#3", "move:8"]);
    expect(session.store.getState().boardAsk).toMatchObject({ ticket: 3 });
    expect(session.store.getState().boardLoad).toEqual({ status: "ready" });
    runner.dispose();
  });
});

/** The runner's mailbox and the board's news have run their course. */
const settledMail = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("GameRunner camera", () => {
  function cameraFixture() {
    const game = {
      zoomStep: vi.fn().mockResolvedValue(undefined),
      fitBoard: vi.fn().mockResolvedValue(undefined),
      restoreView: vi.fn().mockResolvedValue(undefined),
      centerOn: vi.fn().mockResolvedValue(undefined),
    };
    const runner = new GameRunner();
    const internals = runner as unknown as {
      game: typeof game;
      handleGameEvent(event: GameEvent): void;
    };
    internals.game = game;
    return { runner, internals, game };
  }

  it("forwards each camera command to the game", async () => {
    const { runner, game } = cameraFixture();

    await runner.zoomStep(1);
    await runner.zoomStep(-1, { x: 40, y: 12 });
    await runner.fitBoard();
    await runner.restoreView();
    await runner.centerOn({ x: 7, y: 9 });

    expect(game.zoomStep).toHaveBeenNthCalledWith(1, 1, undefined);
    expect(game.zoomStep).toHaveBeenNthCalledWith(2, -1, { x: 40, y: 12 });
    expect(game.fitBoard).toHaveBeenCalledOnce();
    expect(game.restoreView).toHaveBeenCalledOnce();
    expect(game.centerOn).toHaveBeenCalledExactlyOnceWith({ x: 7, y: 9 });
    runner.dispose();
  });

  it("gives the engine the motion preference, and every change to it", async () => {
    const query = stubMotionPreference(true);
    try {
      const { runner, internals, createGame, surface, transport } = surfaceFixture();
      const game = bareGame();
      createGame.mockResolvedValue(game);
      internals.startSurface(surface, transport);
      await internals.createGamePromise;

      expect(game.setReducedMotion).toHaveBeenCalledWith(true);

      query.change(false);
      expect(game.setReducedMotion).toHaveBeenLastCalledWith(false);

      runner.dispose();
      expect(query.listeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("holds the board still as the device asks, until the viewer chooses", async () => {
    const query = stubMotionPreference(true);
    try {
      const { runner, internals, createGame, surface, transport } = surfaceFixture();
      const game = bareGame();
      createGame.mockResolvedValue(game);
      internals.startSurface(surface, transport);
      await internals.createGamePromise;
      const still = vi.mocked(game.setStillBoard);

      expect(still).toHaveBeenLastCalledWith(true);
      query.change(false);
      expect(still).toHaveBeenLastCalledWith(false);
      chooseAnimations(false);
      expect(still).toHaveBeenLastCalledWith(true);
      // Only the choice counts from now on.
      chooseAnimations(true);
      query.change(true);
      expect(still).toHaveBeenLastCalledWith(false);

      const calls = still.mock.calls.length;
      runner.dispose();
      chooseAnimations(false);
      expect(still).toHaveBeenCalledTimes(calls);
    } finally {
      useAnimationsChoice.setState({ choice: null });
      vi.unstubAllGlobals();
    }
  });

  it("keeps a choice made while the engine starts", async () => {
    try {
      const { internals, createGame, surface, transport } = surfaceFixture();
      const game = bareGame();
      vi.mocked(game.setCoarsePointer).mockImplementation(async () => chooseAnimations(false));
      createGame.mockResolvedValue(game);
      internals.startSurface(surface, transport);
      await internals.createGamePromise;

      expect(game.setStillBoard).toHaveBeenLastCalledWith(true);
    } finally {
      useAnimationsChoice.setState({ choice: null });
    }
  });

  it("tells the engine a finger is the pointer before it touches", async () => {
    const query = stubMediaQuery("(pointer: coarse)", true);
    try {
      const { runner, internals, createGame, surface, transport } = surfaceFixture();
      const game = bareGame();
      createGame.mockResolvedValue(game);
      internals.startSurface(surface, transport);
      await internals.createGamePromise;

      expect(game.setCoarsePointer).toHaveBeenCalledWith(true);

      // A finger once seen stays: a mouse taking over says nothing.
      query.change(false);
      expect(game.setCoarsePointer).toHaveBeenCalledTimes(1);
      query.change(true);
      expect(game.setCoarsePointer).toHaveBeenCalledTimes(2);

      runner.dispose();
      expect(query.listeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the latest board view for the page to read", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const view = {
      scale: 2,
      fitScale: 0.71,
      maxScale: 4,
      touchFloorScale: 2.5,
      wholeMap: false,
      scaledBy: "board" as const,
      view: { x: 4.5, y: -1, width: 12, height: 20 },
      map: { width: 20, height: 20 },
    };

    internals.handleGameEvent({ type: "BoardView", ...view });

    expect(useGameStore.getState().boardView).toEqual({ type: "BoardView", ...view });
    useGameStore.getState().actions.reset();
    expect(useGameStore.getState().boardView).toBeNull();
    runner.dispose();
  });

  it("keeps whether each archive is fogged, until the screen is reset", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const loaded = (fog: boolean) =>
      ({
        type: "ReplayLoaded",
        gameId: 1,
        mapId: 2,
        day: 1,
        fog,
        teamGame: false,
        players: [],
      }) as GameEvent;

    internals.handleGameEvent(loaded(true));
    expect(useGameStore.getState().replayFog).toBe(true);
    internals.handleGameEvent(loaded(false));
    expect(useGameStore.getState().replayFog).toBe(false);
    internals.handleGameEvent(loaded(true));
    useGameStore.getState().actions.reset();
    expect(useGameStore.getState().replayFog).toBe(false);
    runner.dispose();
  });

  it("keeps each refused tile and why, for the page to say", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const refused = { type: "DestinationRefused", x: 3, y: 4, reason: "cannotJoin" } as GameEvent;

    internals.handleGameEvent(refused);
    internals.handleGameEvent(refused);
    expect(useGameStore.getState().refusal).toEqual({ x: 3, y: 4, reason: "cannotJoin", count: 2 });
    internals.handleGameEvent({
      type: "DestinationRefused",
      x: 1,
      y: 1,
      reason: "noOrders",
    } as GameEvent);
    expect(useGameStore.getState().refusal).toMatchObject({ x: 1, reason: "noOrders", count: 3 });
    useGameStore.getState().actions.reset();
    expect(useGameStore.getState().refusal).toBeNull();
    runner.dispose();
  });

  it("counts what step backs put away, and only step backs", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const counted = () => useGameStore.getState().stepBacks;
    const start = counted();
    const recon = { unit: "recon", factionCode: "bm" } as InspectedUnitReadout;
    const closed = (steppedBack: boolean) =>
      ({ type: "UnitActionsChanged", steppedBack }) as GameEvent;
    const reading = (unit: InspectedUnitReadout | undefined, steppedBack: boolean) =>
      ({ type: "UnitInspectionChanged", unit, steppedBack }) as GameEvent;

    internals.handleGameEvent(reading(recon, false));
    internals.handleGameEvent(closed(false));
    internals.handleGameEvent(reading(undefined, false));
    expect(counted()).toBe(start);

    internals.handleGameEvent(reading(recon, false));
    internals.handleGameEvent(closed(true));
    internals.handleGameEvent(reading(undefined, true));
    expect(counted()).toEqual({
      orders: start.orders + 1,
      units: start.units + 1,
      letGo: recon,
    });
    expect(useGameStore.getState().inspectedUnit).toBeNull();
    // The counts go on across boards, so the next one's are told apart.
    useGameStore.getState().actions.reset();
    expect(counted().orders).toBe(start.orders + 1);
    runner.dispose();
  });

  it("forgets the last board's moment when another board opens, and counts on", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const power = { type: "BoardMoment", kind: "power", day: 9, playerId: 3 } as GameEvent;

    internals.handleGameEvent(power);
    const marked = useGameStore.getState().momentCount;
    expect(useGameStore.getState().moment).toMatchObject({ kind: "power", count: marked });
    internals.handleGameEvent({ type: "BoardOpened", generation: 0, keepView: false });
    expect(useGameStore.getState().moment).toBeNull();
    internals.handleGameEvent(power);
    expect(useGameStore.getState().moment?.count).toBe(marked + 1);
    runner.dispose();
  });

  const seat: MatchBoardKey = { matchId: "seat" };
  it.each<[string, (runner: GameRunner) => Promise<boolean>]>([
    ["an archive", (runner) => runner.loadReplay(new Uint8Array()).accepted],
    ["a move planner", (runner) => runner.loadMovePlanner(new Uint8Array(), {} as never).accepted],
    ["a lesson", (runner) => runner.loadLesson({} as never).accepted],
    ["a lesson gone back in", (runner) => runner.returnLesson(2).accepted],
    ["a map preview", (runner) => runner.loadMapPreview(1).accepted],
    ["the editor", (runner) => runner.openEditor({} as AwbrnMapDocument).accepted],
    ["a blank editor", (runner) => runner.openBlankEditor(20, 20).accepted],
    [
      "a live board sent again",
      (runner) => runner.loadLiveMatch(seat, {} as AwbrnMapDocument, [], {}, 0, true).accepted,
    ],
  ])("forgets what the last board left as %s opens, and nothing before", async (_, open) => {
    const { runner, lastSent, hear, opens } = await boardFixture({
      newReplay: settles(),
      loadMovePlanner: settles(),
      loadLesson: settles(),
      returnLesson: settles(),
      loadMapPreview: settles(),
      openEditor: settles(),
      openBlankEditor: settles(),
      loadLiveMatch: settles(),
      leaveMatchBoard: settles(),
    });
    useGameStore.getState().actions.reset();
    const power = { type: "BoardMoment", kind: "power", day: 9, playerId: 3 } as GameEvent;

    // Told on a board its page already holds, so only the load forgets it.
    runner.claimBoard(seat);
    opens();
    hear(lastSent(), [
      power,
      {
        type: "AreaStrikesPreviewed",
        playerId: 3,
        strikes: [],
        error: undefined,
        canUndo: false,
        canRedo: false,
      },
      { type: "PlannerSelectionChanged", unit: {} } as GameEvent,
      { type: "LessonReport", position: 1 } as GameEvent,
    ]);
    const left = () => {
      const { moment, areaStrikes, plannerSelection, lesson } = useGameStore.getState();
      return { moment, areaStrikes, plannerSelection, lesson };
    };
    expect(Object.values(left())).not.toContain(null);
    await open(runner);
    // The board on screen stays as it was until the next opens, and a lesson left says no more.
    hear(lastSent() - 1, [{ type: "LessonReport", position: 2 } as GameEvent]);
    expect(Object.values(left())).not.toContain(null);
    expect(left().lesson?.position).toBe(1);
    opens();
    expect(left()).toEqual({
      moment: null,
      areaStrikes: null,
      plannerSelection: null,
      lesson: null,
    });
    runner.dispose();
  });

  it("does not hand the next editor screen the board the last one left", () => {
    const { runner, internals } = cameraFixture();
    const report = { type: "EditorStateChanged", historyId: 3 } as GameEvent;

    internals.handleGameEvent(report);
    const late = vi.fn();
    runner.setEditorStateHandler(late);
    expect(late).toHaveBeenCalledWith(report);

    runner.setEditorStateHandler(undefined);
    const next = vi.fn();
    runner.setEditorStateHandler(next);
    expect(next).not.toHaveBeenCalled();
    runner.dispose();
  });
});
