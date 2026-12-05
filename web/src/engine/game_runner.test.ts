import { describe, expect, it, vi } from "vitest";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import { GameRunner } from "./game_runner.ts";
import type { CanvasCourierSurface, CanvasCourierTransport } from "#/canvas_courier/index.ts";
import type { GameWorker } from "./worker_types.ts";
import type { GameEvent } from "#/wasm/awbrn_wasm.js";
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

describe("GameRunner comparing renderers", () => {
  it("gives Pixi the first canvas and Bevy the companion, the same size", async () => {
    const { runner, internals, createGame, surface, transport } = surfaceFixture();
    (internals as unknown as { mode: string }).mode = "compare";
    // The worker sets the comparisons' interval itself: one that has no Bevy
    // build compares nothing, and asking it would fail the board.
    const game = {
      ...bareGame(),
      setParityInterval: vi.fn().mockRejectedValue(new Error("no monitor")),
    };
    createGame.mockResolvedValue(game as unknown as GameInstance);
    const companion = {
      canvas: {} as HTMLCanvasElement,
      offscreen: { width: 300, height: 150 } as OffscreenCanvas,
    };
    internals.startSurface({ ...surface, companion }, transport);
    await internals.createGamePromise;

    expect(createGame.mock.calls[0]![0]).toEqual({
      pixi: surface.offscreen,
      bevy: companion.offscreen,
    });
    expect(companion.offscreen).toMatchObject({ width: 960, height: 640 });
    expect(game.setParityInterval).not.toHaveBeenCalled();
    expect(internals.game).toBe(game);
    runner.dispose();
  });
});

describe("GameRunner live transitions", () => {
  it("applies updates received during the live baseline after the baseline", async () => {
    const game = {
      applyLiveTransition: vi.fn().mockResolvedValue(undefined),
      loadLiveMatch: vi.fn().mockResolvedValue(undefined),
    };
    const runner = new GameRunner();
    const internals = runner as unknown as {
      game: typeof game;
    };
    internals.game = game;

    const first = {} as ObservedTransition;
    const second = {} as ObservedTransition;
    await runner.applyLiveTransition(first);
    await runner.applyLiveTransition(second);
    await runner.loadLiveMatch({} as AwbrnMapDocument, [], {});

    expect(game.loadLiveMatch).toHaveBeenCalledOnce();
    expect(game.applyLiveTransition).toHaveBeenNthCalledWith(1, first);
    expect(game.applyLiveTransition).toHaveBeenNthCalledWith(2, second);
    runner.dispose();
  });
});

describe("GameRunner camera", () => {
  function cameraFixture() {
    const game = {
      zoomStep: vi.fn().mockResolvedValue(undefined),
      fitBoard: vi.fn().mockResolvedValue(undefined),
      zoomTo: vi.fn().mockResolvedValue(undefined),
      restoreView: vi.fn().mockResolvedValue(undefined),
      centerOn: vi.fn().mockResolvedValue(undefined),
      setClearColor: vi.fn().mockResolvedValue(undefined),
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
    await runner.zoomTo(2.5, { x: 3, y: 4 });
    await runner.restoreView();
    await runner.centerOn({ x: 7, y: 9 });
    await runner.centerOn({ x: 1, y: 2 }, false);
    await runner.setClearColor({ r: 10, g: 17, b: 40, a: 1 });

    expect(game.zoomStep).toHaveBeenNthCalledWith(1, 1, undefined);
    expect(game.zoomStep).toHaveBeenNthCalledWith(2, -1, { x: 40, y: 12 });
    expect(game.fitBoard).toHaveBeenCalledOnce();
    expect(game.zoomTo).toHaveBeenCalledWith(2.5, { x: 3, y: 4 });
    expect(game.restoreView).toHaveBeenCalledOnce();
    expect(game.centerOn).toHaveBeenNthCalledWith(1, { x: 7, y: 9 }, true);
    expect(game.centerOn).toHaveBeenNthCalledWith(2, { x: 1, y: 2 }, false);
    expect(game.setClearColor).toHaveBeenCalledWith({ r: 10, g: 17, b: 40, a: 1 });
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
      wholeMapAsks: 0,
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
