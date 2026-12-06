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
    createGame.mock.calls[0]![4]!([{ type: "NewDay", day: 7 }]);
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

describe("GameRunner live transitions", () => {
  it("applies updates received during the live baseline after the baseline", async () => {
    const game = {
      applyLiveTransition: vi.fn().mockResolvedValue(undefined),
      leaveMatchBoard: vi.fn().mockResolvedValue(undefined),
      loadLiveMatch: vi.fn().mockResolvedValue(undefined),
    };
    const runner = new GameRunner();
    const internals = runner as unknown as {
      game: typeof game;
    };
    internals.game = game;

    const first = {} as ObservedTransition;
    const second = {} as ObservedTransition;
    const board: MatchBoardKey = { matchId: "m1" };
    runner.claimBoard(board);
    await runner.applyLiveTransition(board, first);
    await runner.applyLiveTransition(board, second);
    await runner.loadLiveMatch(board, {} as AwbrnMapDocument, [], {});

    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    expect(game.applyLiveTransition).toHaveBeenNthCalledWith(1, first);
    expect(game.applyLiveTransition).toHaveBeenNthCalledWith(2, second);
    runner.dispose();
  });
});

describe("GameRunner moving from one match to another", () => {
  function matchFixture() {
    let finishMap!: () => void;
    const game = {
      applyLiveTransition: vi.fn().mockResolvedValue(undefined),
      applyReviewState: vi.fn().mockResolvedValue(undefined),
      enterBoardReview: vi.fn().mockResolvedValue(undefined),
      exitBoardReview: vi.fn().mockResolvedValue(undefined),
      leaveMatchBoard: vi.fn().mockResolvedValue(undefined),
      loadLiveMatch: vi.fn().mockResolvedValue(undefined),
      loadMatchMap: vi.fn(
        () =>
          new Promise<void>((done) => {
            finishMap = done;
          }),
      ),
    };
    const runner = new GameRunner();
    (runner as unknown as { game: typeof game }).game = game;
    // The map finishes loading when the test says, once the engine is asked.
    const finishLoading = async () => {
      await vi.waitFor(() => expect(game.loadMatchMap).toHaveBeenCalled());
      finishMap();
    };
    return { runner, game, finishMap: finishLoading };
  }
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
    view: { x: 4.5, y: 4.67, width: 12, height: 20 },
    map: { width: 20, height: 20 },
  };

  it("opens another match's board on an empty store, and the same match's on its own", async () => {
    const { runner, game, finishMap } = matchFixture();
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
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
    await finishMap();
    await watched;
    // A watcher's map goes whole, units too: the seats' armies are read from
    // them as well, as on the seats' own boards.
    expect(game.loadMatchMap).toHaveBeenCalledWith(watchedMap, [], true);
    runner.dispose();
  });

  it("loads the same match's board again in place, as after a reconnect", async () => {
    const { runner, game } = matchFixture();
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    actions.setCurrentDay(3);
    actions.setPlayerRoster(roster);
    game.leaveMatchBoard.mockClear();

    let reload!: () => void;
    game.loadLiveMatch.mockReturnValueOnce(
      new Promise<void>((done) => {
        reload = done;
      }),
    );
    const observation = { units: "as the seat sees them now" };
    const again = runner.loadLiveMatch(seat, map, [], observation, true);
    await vi.waitFor(() => expect(game.loadLiveMatch).toHaveBeenCalledTimes(2));
    expect(game.loadLiveMatch).toHaveBeenLastCalledWith(map, [], observation, true);
    // A move sent while it reloads goes on after the board it reloads.
    const move = { post: "the seat's next" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, move);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    reload();
    await again;

    expect(game.applyLiveTransition.mock.calls).toEqual([[move]]);
    expect(game.leaveMatchBoard).not.toHaveBeenCalled();
    expect(useGameStore.getState()).toMatchObject({ currentDay: 3, playerRoster: roster });
    runner.dispose();
  });

  it("holds a move sent just after a reconnect's board for that board, not the one it replaces", async () => {
    const { runner, game } = matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});

    // The reconnect's board loads once React has drawn it; the clock that ran
    // out while the page was away is sent straight after it.
    runner.expectBaseline(seat);
    const timeout = { post: "the turn the clock ended" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, timeout);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    await runner.loadLiveMatch(
      seat,
      map,
      [],
      { units: "as the seat saw them on reconnecting" },
      true,
    );

    expect(game.applyLiveTransition.mock.calls).toEqual([[timeout]]);
    expect(game.loadLiveMatch.mock.invocationCallOrder[1]).toBeLessThan(
      game.applyLiveTransition.mock.invocationCallOrder[0]!,
    );
    runner.dispose();
  });

  it("drops the moves a replaced board waited for, and keeps those sent after the board replacing it", async () => {
    const { runner, game } = matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});

    // Two reconnects' boards are sent before React draws the first: only the
    // second loads, and it holds what the page was sent after the first.
    runner.expectBaseline(seat);
    const before = { post: "a move the second board holds" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, before);
    runner.expectBaseline(seat);
    const after = { post: "a move after the second board" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, after);
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    await runner.loadLiveMatch(seat, map, [], { units: "as the second board has them" }, true);

    expect(game.applyLiveTransition.mock.calls).toEqual([[after]]);
    runner.dispose();
  });

  it("takes the board from the last match as the next match's page opens", async () => {
    const { runner, game } = matchFixture();
    const internals = runner as unknown as { receiveGameEvents(events: GameEvent[]): void };
    const { actions } = useGameStore.getState();
    const seat: MatchBoardKey = { matchId: "seat" };
    await runner.loadLiveMatch(seat, map, [], {});
    actions.setCurrentDay(3);
    actions.setPlayerRoster(roster);
    internals.receiveGameEvents([boardView]);
    expect(useGameStore.getState().boardView).not.toBeNull();
    // The whole map was pressed for, and the engine has not answered yet.
    actions.setWholeMapAsked(true);
    game.leaveMatchBoard.mockClear();

    // Before any connection of its own, the next page shows nothing of the
    // last match, and the engine puts its board away.
    let leave!: () => void;
    game.leaveMatchBoard.mockReturnValueOnce(
      new Promise<void>((done) => {
        leave = done;
      }),
    );
    const watcher: MatchBoardKey = { matchId: "watched" };
    runner.claimBoard(watcher);
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    expect(useGameStore.getState()).toMatchObject({
      boardView: null,
      currentDay: 1,
      playerRoster: null,
      // The next board opens as a fresh load would, not still asking.
      wholeMapAsked: false,
    });
    // What the board being put away still reports is not shown.
    internals.receiveGameEvents([boardView, { type: "NewDay", day: 3 } as GameEvent]);
    expect(useGameStore.getState()).toMatchObject({ boardView: null, currentDay: 1 });
    leave();

    // A connection that fails sends no board: none is loaded, and what the
    // page was sent before is not put on any.
    await runner.applyLiveTransition(seat, {} as ObservedTransition);
    await vi.waitFor(() => expect((runner as unknown as { leaving: unknown }).leaving).toBeNull());
    expect(game.loadMatchMap).not.toHaveBeenCalled();
    expect(game.applyLiveTransition).not.toHaveBeenCalled();
    expect(useGameStore.getState()).toMatchObject({ boardView: null, playerRoster: null });

    // Claimed again, as a page mounting twice is, it is left only once.
    runner.claimBoard(watcher);
    expect(game.leaveMatchBoard).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("loads no board for a page that has gone while the engine put the last away", async () => {
    const { runner, game } = matchFixture();
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    let leave!: () => void;
    game.leaveMatchBoard.mockReturnValueOnce(
      new Promise<void>((done) => {
        leave = done;
      }),
    );
    const first: MatchBoardKey = { matchId: "first" };
    const loading = runner.loadLiveMatch(first, map, [], {});
    runner.claimBoard({ matchId: "second" });
    leave();
    await loading;
    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    runner.dispose();
  });

  it("gives a board that finishes loading for a page that has gone nothing of the next page's", async () => {
    const { runner, game } = matchFixture();
    let finishSeat!: () => void;
    game.loadLiveMatch.mockReturnValueOnce(
      new Promise<void>((done) => {
        finishSeat = done;
      }),
    );
    const seat = runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    await vi.waitFor(() => expect(game.loadLiveMatch).toHaveBeenCalledOnce());

    // The next page claims the board and is sent a move before its own loads.
    const watcher: MatchBoardKey = { matchId: "watched" };
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    runner.claimBoard(watcher);
    await runner.applyLiveTransition(watcher, next);
    finishSeat();
    await seat;
    expect(game.applyLiveTransition).not.toHaveBeenCalled();

    // Its own board takes it.
    await runner.loadLiveMatch(watcher, map, [], {});
    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    runner.dispose();
  });

  it("leaves what the next page is sent for its own board while the last board takes its own", async () => {
    const { runner, game } = matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const early = { post: "the seat's" } as unknown as ObservedTransition;
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    let applied!: () => void;
    game.applyLiveTransition.mockReturnValueOnce(
      new Promise<void>((done) => {
        applied = done;
      }),
    );
    runner.claimBoard(seat);
    await runner.applyLiveTransition(seat, early);
    const seatLoad = runner.loadLiveMatch(seat, map, [], {});
    await vi.waitFor(() => expect(game.applyLiveTransition).toHaveBeenCalledOnce());

    // The next page claims the board, and is sent a move, while the seat's
    // board is still taking what its page was sent.
    const watcher: MatchBoardKey = { matchId: "watched" };
    runner.claimBoard(watcher);
    await runner.applyLiveTransition(watcher, next);
    applied();
    await seatLoad;
    expect(game.applyLiveTransition.mock.calls).toEqual([[early]]);

    // Its own board takes it, once loaded.
    await runner.loadLiveMatch(watcher, map, [], {});
    expect(game.applyLiveTransition.mock.calls).toEqual([[early], [next]]);
    runner.dispose();
  });

  it("stops putting the last page's moves on the board once the next page claims it", async () => {
    const { runner, game } = matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const first = { post: "the seat's first" } as unknown as ObservedTransition;
    const second = { post: "the seat's second" } as unknown as ObservedTransition;
    let applied!: () => void;
    game.applyLiveTransition.mockReturnValueOnce(
      new Promise<void>((done) => {
        applied = done;
      }),
    );
    // Two moves wait for the seat's board, which takes them one by one.
    runner.claimBoard(seat);
    await runner.applyLiveTransition(seat, first);
    await runner.applyLiveTransition(seat, second);
    const seatLoad = runner.loadLiveMatch(seat, map, [], {});
    await vi.waitFor(() => expect(game.applyLiveTransition).toHaveBeenCalledOnce());

    // The next page claims the board while the first move goes on: the second
    // is the seat's, and is not put on the board the next page now holds.
    runner.claimBoard({ matchId: "watched" });
    applied();
    await seatLoad;
    expect(game.applyLiveTransition.mock.calls).toEqual([[first]]);
    runner.dispose();
  });

  it("puts nothing from a page that has gone on the next page's board", async () => {
    const { runner, game, finishMap } = matchFixture();
    const seat: MatchBoardKey = { matchId: "seat" };
    const watcher: MatchBoardKey = { matchId: "watched" };
    await runner.loadLiveMatch(seat, map, [], {});
    const watched = runner.loadMatchMap(watcher, map, [], true);

    // The page that left is still answered while the next board loads.
    const late = { post: "the seat's" } as unknown as ObservedTransition;
    const next = { post: "the watched match's" } as unknown as ObservedTransition;
    await runner.applyLiveTransition(seat, late);
    await runner.exitBoardReview(seat);
    await runner.applyReviewState(seat, late);
    await runner.applyLiveTransition(watcher, next);
    await finishMap();
    await watched;
    // And after it is in place.
    await runner.applyLiveTransition(seat, late);
    await runner.enterBoardReview(seat);

    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
    expect(game.applyReviewState).not.toHaveBeenCalled();
    expect(game.exitBoardReview).not.toHaveBeenCalled();
    expect(game.enterBoardReview).not.toHaveBeenCalled();

    // The same match opened again on a page of its own takes up none of it.
    await runner.loadLiveMatch({ matchId: "seat" }, map, [], {});
    expect(game.applyLiveTransition.mock.calls).toEqual([[next]]);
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

  it("forgets the last board's moment when another archive opens, and counts on", () => {
    const { runner, internals } = cameraFixture();
    useGameStore.getState().actions.reset();
    const power = { type: "BoardMoment", kind: "power", day: 9, playerId: 3 } as GameEvent;

    internals.handleGameEvent(power);
    const marked = useGameStore.getState().momentCount;
    expect(useGameStore.getState().moment).toMatchObject({ kind: "power", count: marked });
    internals.handleGameEvent({
      type: "ReplayLoaded",
      gameId: 1,
      mapId: 2,
      day: 1,
      fog: false,
      teamGame: false,
      players: [],
    } as GameEvent);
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
  ])("forgets what the last board left as %s opens", async (_, open) => {
    const game = {
      newReplay: vi.fn().mockResolvedValue(undefined),
      loadMovePlanner: vi.fn().mockResolvedValue(undefined),
      loadMapPreview: vi.fn().mockResolvedValue(undefined),
      openEditor: vi.fn().mockResolvedValue(undefined),
      openBlankEditor: vi.fn().mockResolvedValue(undefined),
      loadLiveMatch: vi.fn().mockResolvedValue(undefined),
      leaveMatchBoard: vi.fn().mockResolvedValue(undefined),
    };
    const runner = new GameRunner();
    const internals = runner as unknown as {
      game: typeof game;
      handleGameEvent(event: GameEvent): void;
    };
    internals.game = game;
    useGameStore.getState().actions.reset();
    const power = { type: "BoardMoment", kind: "power", day: 9, playerId: 3 } as GameEvent;

    // Told on a board its page already holds, so only the load forgets it.
    runner.claimBoard(seat);
    internals.handleGameEvent(power);
    internals.handleGameEvent({
      type: "AreaStrikesPreviewed",
      playerId: 3,
      strikes: [],
      error: undefined,
      canUndo: false,
      canRedo: false,
    });
    internals.handleGameEvent({ type: "PlannerSelectionChanged", unit: {} } as GameEvent);
    const left = () => {
      const { moment, areaStrikes, plannerSelection } = useGameStore.getState();
      return { moment, areaStrikes, plannerSelection };
    };
    expect(Object.values(left())).not.toContain(null);
    await open(runner);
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
