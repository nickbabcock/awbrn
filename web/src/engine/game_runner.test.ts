import { describe, expect, it, vi } from "vitest";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import { GameRunner, type MatchBoardKey } from "./game_runner.ts";
import type { CanvasCourierSurface, CanvasCourierTransport } from "#/canvas_courier/index.ts";
import type { GameWorker } from "./worker_types.ts";
import type { GameEvent, InspectedUnitReadout } from "#/wasm/awbrn_wasm.js";
import { useGameStore } from "./store.ts";

type GameInstance = Awaited<ReturnType<GameWorker["createGame"]>>;

/** A game that accepts the motion preference every new game is given. */
function bareGame(): GameInstance {
  return {
    setReducedMotion: vi.fn().mockResolvedValue(undefined),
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
    createGame.mock.calls[0]![4]!(0, [{ type: "NewDay", day: 7 }]);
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

describe("a disposed GameRunner", () => {
  it("starts no engine for a page that asks it for one after an await", async () => {
    const runner = new GameRunner();
    const internals = runner as unknown as { worker: unknown; rawWorker: unknown };
    runner.dispose();
    const asks: Promise<unknown>[] = [
      runner.readMovePlanner(new Uint8Array()),
      runner.drawSeatedSmallMap({} as AwbrnMapDocument, []),
      runner.forecastBattle({} as never),
      runner.loadBattleCatalog(),
      runner.loadEditorPalette(null),
      runner.loadReplay(new Uint8Array()),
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

/**
 * A runner on a game made of `exports`, which hears the game's events as it
 * hears the worker's, through the callback it gave the game. Unless `ready`
 * is false, the game is ready; otherwise it is once the test calls `ready`.
 */
async function boardFixture<Exports extends Record<string, ReturnType<typeof vi.fn>>>(
  exports: Exports,
  { ready: isReady = true } = {},
) {
  const { runner, internals, createGame, surface, transport } = surfaceFixture();
  const game = { ...bareGame(), ...exports };
  let made!: (game: GameInstance) => void;
  createGame.mockReturnValue(new Promise((resolve) => (made = resolve)));
  internals.startSurface(surface, transport);
  /** The engine is made ready. */
  const ready = async () => {
    made(game as unknown as GameInstance);
    await internals.createGamePromise;
  };
  if (isReady) await ready();
  const deliver = createGame.mock.calls[0]![4]!;
  /** The numbers the engine was given with the boards asked of it, in order. */
  const sent = () =>
    Object.values(exports)
      .flatMap((exported) =>
        exported.mock.calls.map((call, index) => ({
          order: exported.mock.invocationCallOrder[index]!,
          generation: call.at(-1) as unknown,
        })),
      )
      .filter((call): call is { order: number; generation: number } => {
        return typeof call.generation === "number";
      })
      .sort((a, b) => a.order - b.order)
      .map(({ generation }) => generation);
  const lastSent = () => sent().at(-1)!;
  /** The engine says `events` of the board numbered `generation`. */
  const hear = (generation: number, events: GameEvent[]) => deliver(generation, events);
  /** The board asked for last opens, as it does once it is in place. */
  const opens = (keepView = false) => {
    const generation = lastSent();
    hear(generation, [{ type: "BoardOpened", generation, keepView }]);
  };
  return { runner, game: exports, sent, lastSent, hear, opens, ready };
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

describe("GameRunner live transitions", () => {
  it("applies updates received during the live baseline once its board opens", async () => {
    const { runner, game, opens } = await boardFixture({
      applyLiveTransition: settles(),
      leaveMatchBoard: settles(),
      loadLiveMatch: settles(),
    });

    const first = {} as ObservedTransition;
    const second = {} as ObservedTransition;
    const board: MatchBoardKey = { matchId: "m1" };
    runner.claimBoard(board);
    await runner.applyLiveTransition(board, first);
    await runner.applyLiveTransition(board, second);
    await runner.loadLiveMatch(board, {} as AwbrnMapDocument, [], {});
    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();

    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[first], [second]]);
    // Once it is in place, a move goes to it as it comes.
    await runner.applyLiveTransition(board, first);
    expect(game.applyLiveTransition).toHaveBeenCalledTimes(3);
    runner.dispose();
  });
});

describe("GameRunner moving from one match to another", () => {
  const matchFixture = (options?: { ready?: boolean }) =>
    boardFixture(
      {
        applyLiveTransition: settles(),
        applyReviewState: settles(),
        enterBoardReview: settles(),
        exitBoardReview: settles(),
        leaveMatchBoard: settles(),
        loadLiveMatch: settles(),
        loadMatchMap: settles(),
        loadMapPreview: settles(),
        newReplay: settles(),
      },
      options,
    );
  const roster = { players: [] } as unknown as Parameters<
    ReturnType<typeof useGameStore.getState>["actions"]["setPlayerRoster"]
  >[0];
  const map = {} as AwbrnMapDocument;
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
  const day = (day: number) => ({ type: "NewDay", day }) as GameEvent;

  it("opens another match's board on an empty store, and the same match's on its own", async () => {
    const { runner, game, opens } = await matchFixture();
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    actions.setCurrentDay(3);
    actions.setPlayerRoster(roster);

    // The same match opened on a page of its own keeps what it reported: its
    // board is not put away.
    game.leaveMatchBoard.mockClear();
    runner.claimBoard({ matchId: "seat" });
    expect(game.leaveMatchBoard).not.toHaveBeenCalled();
    expect(useGameStore.getState()).toMatchObject({ currentDay: 3, playerRoster: roster });

    // Another match's day and armies are its own, reported afresh.
    const watchedMap = { units: [{ unit: "Infantry" }] } as unknown as AwbrnMapDocument;
    const watched = runner.loadMatchMap({ matchId: "watched" }, watchedMap, [], true);
    expect(useGameStore.getState()).toMatchObject({ currentDay: 1, playerRoster: null });
    await watched;
    // A watcher's map goes whole, units too: the seats' armies are read from
    // them as well, as on the seats' own boards.
    expect(game.loadMatchMap).toHaveBeenCalledWith(watchedMap, [], true, expect.any(Number));
    runner.dispose();
  });

  it("loads the same match's board again in place, as after a reconnect", async () => {
    const { runner, game, sent, hear, opens } = await matchFixture();
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    actions.setCurrentDay(3);
    actions.setPlayerRoster(roster);
    hear(sent().at(-1)!, [boardView]);
    game.leaveMatchBoard.mockClear();

    const observation = { units: "as the seat sees them now" };
    await runner.loadLiveMatch(seat, map, [], observation, true);
    // A number of its own, after the board it reloads.
    const [onScreen, reload] = sent();
    expect(reload).toBeGreaterThan(onScreen!);
    expect(game.loadLiveMatch).toHaveBeenLastCalledWith(map, [], observation, true, reload);
    // The board on screen stays as it was while the next loads.
    expect(useGameStore.getState()).toMatchObject({ currentDay: 3, playerRoster: roster });
    // A move sent while it reloads goes on after the board it reloads.
    const move = { post: "the seat's next" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, move);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    opens(true);

    expect(game.applyLiveTransition.mock.calls).toEqual([[move]]);
    expect(game.leaveMatchBoard).not.toHaveBeenCalled();
    // It says its day and armies again; the view stays until it says its own.
    expect(useGameStore.getState()).toMatchObject({
      boardView,
      currentDay: 1,
      playerRoster: null,
    });
    runner.dispose();
  });

  it("holds a move sent just after a reconnect's board for that board, not the one it replaces", async () => {
    const { runner, game, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});

    // The reconnect's board loads once React has drawn it; the clock that ran
    // out while the page was away is sent straight after it.
    runner.expectBaseline(seat);
    const timeout = { post: "the turn the clock ended" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, timeout);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    // The board on screen opening late does not take it.
    opens();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    await runner.loadLiveMatch(
      seat,
      map,
      [],
      { units: "as the seat saw them on reconnecting" },
      true,
    );
    opens(true);

    expect(game.applyLiveTransition.mock.calls).toEqual([[timeout]]);
    expect(game.loadLiveMatch.mock.invocationCallOrder[1]).toBeLessThan(
      game.applyLiveTransition.mock.invocationCallOrder[0]!,
    );
    runner.dispose();
  });

  it("drops what a connection sent for its board once another connection's board comes", async () => {
    const { runner, game, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();

    // The connection drops twice before the first reconnect's board opens:
    // what the first reconnect sent is the second's board already.
    runner.expectBaseline(seat);
    const stale = { post: "the first reconnect's" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, stale);
    await runner.loadLiveMatch(seat, map, [], {}, true);
    runner.expectBaseline(seat);
    const fresh = { post: "the second reconnect's" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, fresh);
    await runner.loadLiveMatch(seat, map, [], {}, true);
    opens(true);

    expect(game.applyLiveTransition.mock.calls).toEqual([[fresh]]);
    runner.dispose();
  });

  it("takes the board from the last match as the next match's page opens", async () => {
    const { runner, game, lastSent, hear, opens } = await matchFixture();
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    actions.setCurrentDay(3);
    actions.setPlayerRoster(roster);
    const seatsBoard = lastSent();
    hear(seatsBoard, [boardView]);
    expect(useGameStore.getState().boardView).not.toBeNull();
    // The whole map was pressed for, and the engine has not answered yet.
    actions.setWholeMapAsked(true);
    game.leaveMatchBoard.mockClear();

    // Before any connection of its own, the next page shows nothing of the
    // last match, and the engine puts its board away, under a number of its
    // own.
    const watcher: MatchBoardKey = { matchId: "watched" };
    runner.claimBoard(watcher);
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    expect(lastSent()).toBeGreaterThan(seatsBoard);
    expect(useGameStore.getState()).toMatchObject({
      boardView: null,
      currentDay: 1,
      playerRoster: null,
      // The next board opens as a fresh load would, not still asking.
      wholeMapAsked: false,
    });
    // What the board being put away still reports is not shown.
    hear(seatsBoard, [boardView, day(3)]);
    expect(useGameStore.getState()).toMatchObject({ boardView: null, currentDay: 1 });

    // A connection that fails sends no board: none is loaded, and what the
    // page was sent before is not put on any.
    await runner.applyLiveTransition(seat, {} as ObservedTransition);
    expect(game.loadMatchMap).not.toHaveBeenCalled();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    expect(useGameStore.getState()).toMatchObject({ boardView: null, playerRoster: null });

    // Claimed again, as a page mounting twice is, it is left only once.
    runner.claimBoard(watcher);
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("asks for no board for a page that has gone while the engine was made ready", async () => {
    const { runner, game } = await matchFixture();
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    const first: MatchBoardKey = { matchId: "first" };
    const loading = runner.loadLiveMatch(first, map, [], {});
    runner.claimBoard({ matchId: "second" });
    await loading;
    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("sends no board for a page another match's page has claimed while the engine was made ready", async () => {
    const { runner, game, ready } = await matchFixture({ ready: false });
    const loading = runner.loadLiveMatch({ matchId: "first" }, map, [], {});
    runner.claimBoard({ matchId: "second" });
    await ready();
    await loading;
    expect(game.loadLiveMatch).not.toHaveBeenCalled();
    runner.dispose();
  });

  it("holds what a reconnect sends for its own board, not one asked for before it as the engine was made ready", async () => {
    const { runner, game, opens, ready } = await matchFixture({ ready: false });
    const seat: MatchBoardKey = { matchId: "seat" };
    runner.claimBoard(seat);
    runner.expectBaseline(seat);
    const loading = runner.loadLiveMatch(seat, map, [], {});
    // The connection drops and comes back before the engine is ready: what
    // it sends next comes after the reconnect's board.
    runner.expectBaseline(seat);
    const move = { post: "after the reconnect" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, move);
    await ready();
    await loading;
    opens();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();

    await runner.loadLiveMatch(seat, map, [], {}, true);
    opens(true);
    expect(game.applyLiveTransition.mock.calls).toEqual([[move]]);
    runner.dispose();
  });

  it("gives a board that opens for a page that has gone nothing of the next page's", async () => {
    const { runner, game, lastSent, hear, opens } = await matchFixture();
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    const seatsBoard = lastSent();

    // The next page claims the board and is sent a move before its own loads.
    const watcher: MatchBoardKey = { matchId: "watched" };
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    runner.claimBoard(watcher);
    await runner.applyLiveTransition(watcher, next);
    hear(seatsBoard, [{ type: "BoardOpened", generation: seatsBoard, keepView: false }]);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();

    // Its own board takes it.
    await runner.loadLiveMatch(watcher, map, [], {});
    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    runner.dispose();
  });

  it("sends no board for a page another of the same match has replaced, and holds the next page's moves", async () => {
    const { runner, game, opens } = await matchFixture();
    const first: MatchBoardKey = { matchId: "seat" };
    const second: MatchBoardKey = { matchId: "seat" };
    const move = { post: "sent to the page now open" } as unknown as ObservedTransition;
    // The page mounts again before the engine is ready for the first's board.
    const loading = runner.loadLiveMatch(first, map, [], {});
    runner.claimBoard(second);
    await runner.applyLiveTransition(second, move);
    await loading;
    expect(game.loadLiveMatch).not.toHaveBeenCalled();

    await runner.loadLiveMatch(second, map, [], {});
    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[move]]);
    runner.dispose();
  });

  it("puts nothing of what the last page held for its board on the next page's", async () => {
    const { runner, game, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const first = { post: "the seat's first" } as unknown as ObservedTransition;
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    // A move waits for the seat's board, which the next page claims the
    // engine from before it opens.
    runner.claimBoard(seat);
    await runner.applyLiveTransition(seat, first);
    await runner.loadLiveMatch(seat, map, [], {});
    const watcher: MatchBoardKey = { matchId: "watched" };
    runner.claimBoard(watcher);
    await runner.applyLiveTransition(watcher, next);
    await runner.loadLiveMatch(watcher, map, [], {});
    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    runner.dispose();
  });

  /** The engine says the board asked for last, an archive's, could not be loaded. */
  const failsLast = (hear: (generation: number, events: GameEvent[]) => unknown, last: number) =>
    hear(last, [{ type: "BoardFailed", generation: last, reason: "no map" }]);

  it("says an archive's board that failed, and forgets it as the next board is asked for", async () => {
    const pending = waits();
    const { runner, hear, lastSent, opens } = await boardFixture({
      newReplay: settles(),
      loadMapPreview: vi.fn().mockReturnValue(pending.settled),
    });
    await runner.loadReplay(new Uint8Array());
    opens();
    hear(lastSent(), [boardView]);
    await runner.loadReplay(new Uint8Array());
    failsLast(hear, lastSent());
    expect(useGameStore.getState()).toMatchObject({ boardFailure: "no map", boardView: null });

    // Asked for, and not yet taken: the failure is already not news.
    const next = runner.loadMapPreview(7);
    await Promise.resolve();
    expect(useGameStore.getState().boardFailure).toBeNull();
    pending.settle();
    await next;
    runner.dispose();
  });

  it("shows a failure on the runner to no match page claimed after it", async () => {
    const { runner, hear, lastSent } = await matchFixture();
    for (const claimed of [{ matchId: "next" }, { matchId: "next" }]) {
      await runner.loadReplay(new Uint8Array());
      failsLast(hear, lastSent());
      expect(useGameStore.getState().boardFailure).toBe("no map");
      // Another match's page, or the same match's on a new connection.
      runner.claimBoard(claimed);
      expect(useGameStore.getState().boardFailure).toBeNull();
    }
    runner.dispose();
  });

  it("keeps the moves a match page holds when another board on its runner fails", async () => {
    const { runner, game, hear, lastSent, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const held = { post: "held" } as unknown as ObservedTransition;
    runner.claimBoard(seat);
    await runner.applyLiveTransition(seat, held);
    await runner.loadReplay(new Uint8Array());
    failsLast(hear, lastSent());

    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[held]]);
    runner.dispose();
  });

  it("puts what a reconnect held on no archive the same runner opens", async () => {
    const { runner, game, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    // The connection drops, and its next board holds a move, as the match
    // ends and its page shows the archive on the same runner.
    runner.expectBaseline(seat);
    await runner.applyLiveTransition(seat, { post: "held" } as unknown as ObservedTransition);
    await runner.loadReplay(new Uint8Array());
    opens();
    expect(game.newReplay).toHaveBeenCalledOnce();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    runner.dispose();
  });

  it("puts nothing from a page that has gone on the next page's board", async () => {
    const { runner, game, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const watcher: MatchBoardKey = { matchId: "watched" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    await runner.loadMatchMap(watcher, map, [], true);

    // The page that left is still answered while the next board loads.
    const late = { post: "the seat's" } as unknown as ObservedTransition;
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, late);
    await runner.exitBoardReview(seat);
    await runner.applyReviewState(seat, late);
    await runner.applyLiveTransition(watcher, next);
    opens();
    // And after it is in place.
    await runner.applyLiveTransition(seat, late);
    await runner.enterBoardReview(seat);

    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    expect(game.applyReviewState).not.toHaveBeenCalled();
    expect(game.exitBoardReview).not.toHaveBeenCalled();
    expect(game.enterBoardReview).not.toHaveBeenCalled();

    // The same match opened again on a page of its own takes up none of it.
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    opens();
    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    runner.dispose();
  });

  it("hears the board on screen again when the board asked for is refused", async () => {
    const { runner, game, lastSent, hear, opens } = await matchFixture();
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    opens();
    const onScreen = lastSent();
    game.loadLiveMatch.mockRejectedValueOnce(new Error("Invalid awbrn live match map"));
    await expect(runner.loadLiveMatch({ matchId: "seat" }, map, [], {}, true)).rejects.toThrow(
      "Invalid",
    );
    hear(onScreen, [day(6)]);
    expect(useGameStore.getState().currentDay).toBe(6);
    runner.dispose();
  });

  it("puts what a page holds on its board sent once, when that board sent again is refused before it opens", async () => {
    for (const opensWhileAsked of [false, true]) {
      const { runner, game, lastSent, hear } = await matchFixture();
      const seat: MatchBoardKey = { matchId: "seat" };
      const move = { post: "the seat's next" } as unknown as ObservedTransition;
      await runner.loadLiveMatch(seat, map, [], {});
      const first = lastSent();
      await runner.applyLiveTransition(seat, move);

      // Sent again for the same page, with no new board said to be coming,
      // and refused: the first board still stands.
      const again = waits();
      game.loadLiveMatch.mockReturnValueOnce(again.settled);
      const resent = runner.loadLiveMatch(seat, map, [], {}, true);
      await vi.waitFor(() => expect(game.loadLiveMatch).toHaveBeenCalledTimes(2));
      const opened = () =>
        hear(first, [{ type: "BoardOpened", generation: first, keepView: false }]);
      if (opensWhileAsked) opened();
      again.refuse(new Error("Invalid match players"));
      await expect(resent).rejects.toThrow("Invalid");
      if (!opensWhileAsked) opened();

      expect(game.applyLiveTransition.mock.calls, `opens while asked: ${opensWhileAsked}`).toEqual([
        [move],
      ]);
      runner.dispose();
    }
  });

  it("hears the board on screen again when two boards asked for after it are refused", async () => {
    const { runner, game, sent, hear } = await matchFixture();
    await runner.loadMapPreview(1);
    const [onScreen] = sent();
    hear(onScreen!, [{ type: "BoardOpened", generation: onScreen!, keepView: false }]);
    // An archive is still read as a map preview is asked for; both are refused,
    // the later first.
    const reading = waits();
    game.newReplay.mockReturnValueOnce(reading.settled);
    const archive = runner.loadReplay(new Uint8Array());
    await vi.waitFor(() => expect(game.newReplay).toHaveBeenCalledOnce());
    game.loadMapPreview.mockRejectedValueOnce(new Error("no such map"));
    await expect(runner.loadMapPreview(2)).rejects.toThrow("no such map");
    reading.refuse(new Error("not an archive"));
    await expect(archive).rejects.toThrow("not an archive");

    // No number was given twice.
    expect(new Set(sent()).size).toBe(3);
    hear(onScreen!, [day(6)]);
    expect(useGameStore.getState().currentDay).toBe(6);
    runner.dispose();
  });

  it("hears a board asked for after one that is then refused, and not the one before both", async () => {
    const { runner, game, lastSent, hear } = await matchFixture();
    await runner.loadMapPreview(1);
    const before = lastSent();
    hear(before, [{ type: "BoardOpened", generation: before, keepView: false }, day(2)]);
    const reading = waits();
    game.newReplay.mockReturnValueOnce(reading.settled);
    const archive = runner.loadReplay(new Uint8Array());
    await vi.waitFor(() => expect(game.newReplay).toHaveBeenCalledOnce());
    await runner.loadMapPreview(2);
    const preview = lastSent();
    reading.refuse(new Error("not an archive"));
    await expect(archive).rejects.toThrow("not an archive");

    // The board the preview replaces is on its way out.
    hear(before, [day(9)]);
    expect(useGameStore.getState().currentDay).toBe(2);
    hear(preview, [{ type: "BoardOpened", generation: preview, keepView: false }, day(4)]);
    expect(useGameStore.getState().currentDay).toBe(4);
    runner.dispose();
  });

  it("hears what the board before said while one asked for after it was read and then refused", async () => {
    const { runner, game, lastSent, hear } = await matchFixture();
    const { actions } = useGameStore.getState();
    actions.setCurrentDay(2);
    actions.setPlayerRoster(roster);
    await runner.loadMapPreview(1);
    const preview = lastSent();
    const reading = waits();
    game.newReplay.mockReturnValueOnce(reading.settled);
    const archive = runner.loadReplay(new Uint8Array());
    await vi.waitFor(() => expect(game.newReplay).toHaveBeenCalledOnce());

    // The preview opens as the archive is read, and is not heard while the
    // archive may yet be taken on.
    hear(preview, [{ type: "BoardOpened", generation: preview, keepView: false }, day(4)]);
    expect(useGameStore.getState()).toMatchObject({ currentDay: 2, playerRoster: roster });
    reading.refuse(new Error("not an archive"));
    await expect(archive).rejects.toThrow("not an archive");
    // Refused: the preview's opening forgets the board before it.
    expect(useGameStore.getState()).toMatchObject({ currentDay: 4, playerRoster: null });

    // Taken on, a board leaves nothing of the one before it to be heard.
    const next = waits();
    game.newReplay.mockReturnValueOnce(next.settled);
    const taken = runner.loadReplay(new Uint8Array());
    await vi.waitFor(() => expect(game.newReplay).toHaveBeenCalledTimes(2));
    hear(preview, [day(6)]);
    next.settle();
    await taken;
    expect(useGameStore.getState().currentDay).toBe(4);
    runner.dispose();
  });

  it("says the board before failed while one asked for after it waited to be refused", async () => {
    const { runner, game, lastSent, hear } = await matchFixture();
    await runner.loadMapPreview(1);
    const preview = lastSent();
    const reading = waits();
    game.loadMapPreview.mockReturnValueOnce(reading.settled);
    // The preview fails while the next is asked for, which is then refused.
    const refused = runner.loadMapPreview(2);
    await vi.waitFor(() => expect(game.loadMapPreview).toHaveBeenCalledTimes(2));
    failsLast(hear, preview);
    expect(useGameStore.getState().boardFailure).toBeNull();
    reading.refuse(new Error("no such map"));
    await expect(refused).rejects.toThrow("no such map");
    expect(useGameStore.getState().boardFailure).toBe("no map");
    runner.dispose();
  });

  it("sends no board a page asked for once another is asked for, and holds its moves for the next", async () => {
    const { runner, game, sent, lastSent, hear, opens } = await matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    opens();
    const onScreen = lastSent();
    // A reconnect's board is asked for twice before the engine is ready for
    // the first; the second, the only one sent, is refused.
    runner.expectBaseline(seat);
    const move = { post: "after the reconnect" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, move);
    game.loadLiveMatch.mockRejectedValueOnce(new Error("bad map"));
    const superseded = runner.loadLiveMatch(seat, map, [], {}, true);
    const refused = runner.loadLiveMatch(seat, map, [], {}, true);
    await superseded;
    await expect(refused).rejects.toThrow("bad map");
    // One of the two reached the engine.
    expect(sent().slice(sent().indexOf(onScreen) + 1)).toHaveLength(1);

    // The board on screen is heard again, and the move waits for a board.
    hear(onScreen, [day(5)]);
    expect(useGameStore.getState().currentDay).toBe(5);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    await runner.loadLiveMatch(seat, map, [], {}, true);
    opens(true);
    expect(game.applyLiveTransition.mock.calls).toEqual([[move]]);
    runner.dispose();
  });
});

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
    await runner.centerOn({ x: 1, y: 2 }, false);

    expect(game.zoomStep).toHaveBeenNthCalledWith(1, 1, undefined);
    expect(game.zoomStep).toHaveBeenNthCalledWith(2, -1, { x: 40, y: 12 });
    expect(game.fitBoard).toHaveBeenCalledOnce();
    expect(game.restoreView).toHaveBeenCalledOnce();
    expect(game.centerOn).toHaveBeenNthCalledWith(1, { x: 7, y: 9 }, true);
    expect(game.centerOn).toHaveBeenNthCalledWith(2, { x: 1, y: 2 }, false);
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
  it.each<[string, (runner: GameRunner) => Promise<void>]>([
    ["an archive", (runner) => runner.loadReplay(new Uint8Array())],
    ["a move planner", (runner) => runner.loadMovePlanner(new Uint8Array(), {} as never)],
    ["a map preview", (runner) => runner.loadMapPreview(1)],
    ["the editor", (runner) => runner.openEditor({} as AwbrnMapDocument)],
    ["a blank editor", (runner) => runner.openBlankEditor(20, 20)],
    [
      "a live board sent again",
      (runner) => runner.loadLiveMatch(seat, {} as AwbrnMapDocument, [], {}, true),
    ],
  ])("forgets what the last board left as %s opens, and nothing before", async (_, open) => {
    const { runner, lastSent, hear, opens } = await boardFixture({
      newReplay: settles(),
      loadMovePlanner: settles(),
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
    ]);
    const left = () => {
      const { moment, areaStrikes, plannerSelection } = useGameStore.getState();
      return { moment, areaStrikes, plannerSelection };
    };
    expect(Object.values(left())).not.toContain(null);
    await open(runner);
    // The board on screen stays as it was until the next opens.
    expect(Object.values(left())).not.toContain(null);
    opens();
    expect(left()).toEqual({ moment: null, areaStrikes: null, plannerSelection: null });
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
