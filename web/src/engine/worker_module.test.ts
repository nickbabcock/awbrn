import { afterEach, describe, expect, it, vi } from "vitest";
import { editorFixture, fixtureDrain } from "../../test/draw_list_fixture.ts";
import { ModelBackend } from "./render/draw_list/applier.ts";
import type { EngineBuild } from "./render/engine_loader.ts";
import { engine } from "./render/engine_loader.ts";
import { compareFrames } from "./render/parity/control.ts";
import { PixiBackend } from "./render/pixi/backend.ts";
import { createGame } from "./worker_module.ts";
import type { GameSurfaces } from "./worker_module.ts";
import type { GameEvent } from "#/wasm/awbrn_wasm.js";
import type { BoardNews } from "./event_post.ts";

vi.mock("./render/engine_loader.ts", () => ({ engine: vi.fn(), selectBuild: vi.fn() }));
vi.mock("./render/pixi/backend.ts", () => ({ PixiBackend: { create: vi.fn() } }));
vi.mock("./render/pixi/sheet_loader.ts", () => ({
  loadSheets: () => new Map(),
  settleSheets: async () => new Map(),
}));
vi.mock("./render/parity/control.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./render/parity/control.ts")>();
  return { ...actual, compareFrames: vi.fn(actual.compareFrames) };
});

const panicMessage = vi.fn(() => "panicked at board.rs:12:5");

/**
 * The engine, as the worker sees it: an app that records what it was made
 * with and drains the editor fixture's frames, one an update.
 */
function fakeEngine(build: EngineBuild) {
  const frames = editorFixture.frames.map(fixtureDrain);
  const memory = { buffer: new ArrayBuffer(0) };
  const made: unknown[][] = [];
  class BevyApp {
    #next = 0;
    constructor(...args: unknown[]) {
      made.push(args);
    }
    update() {}
    set_frame_time() {}
    set_reduced_motion() {}
    new_replay() {}
    preview_map() {}
    load_live_match() {}
    leave_match_board() {}
    review_show() {}
    drain_draw_list() {
      const { drain, memory: drained } = frames[Math.min(this.#next++, frames.length - 1)]!;
      memory.buffer = drained.buffer;
      return drain;
    }
  }
  vi.mocked(engine).mockResolvedValue({
    build,
    glue: {
      BevyApp,
      drawNodeLayout: () => editorFixture.layout,
      panicMessage,
    },
    memory,
  } as never);
  return made;
}

/** The backend `PixiBackend.create` gives, which keeps what it is sent. */
function fakeBackend() {
  const backend = Object.assign(new ModelBackend(), { render: vi.fn(), resize: vi.fn() });
  vi.mocked(PixiBackend.create).mockResolvedValue(backend as unknown as PixiBackend);
  return backend;
}

const pixi = { label: "pixi" } as unknown as OffscreenCanvas;
const bevy = { label: "bevy" } as unknown as OffscreenCanvas;

async function start(surfaces: GameSurfaces, onEvents: (news: BoardNews) => void = () => {}) {
  const ticks: (() => void)[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => ticks.push(callback));
  const uncaught = new Map<string, (event: object) => void>();
  vi.stubGlobal("addEventListener", (type: string, listener: (event: object) => void) =>
    uncaught.set(type, listener),
  );
  const game = await createGame(
    surfaces,
    { width: 64, height: 32, scaleFactor: 1 },
    new Map(),
    { buffer: new SharedArrayBuffer(64 + 8 * 32), capacity: 8 },
    onEvents,
  );
  return { game, tick: () => ticks.shift()!(), uncaught };
}

describe("createGame", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("draws Pixi's board from the engine's draw list, the engine drawing nothing itself", async () => {
    const made = fakeEngine("pixi");
    const backend = fakeBackend();
    const { game, tick } = await start({ mode: "pixi", pixi });
    const [canvas, , , options] = made[0]!;
    expect(canvas).toBeNull();
    expect(options).toEqual({ drawList: true });
    expect(PixiBackend.create).toHaveBeenCalledWith(
      expect.objectContaining({ canvas: pixi, preserveDrawingBuffer: false }),
    );

    tick();
    expect(backend.nodes.size).toBeGreaterThan(0);
    expect(backend.render).toHaveBeenCalledOnce();
    await expect(game.parity()).resolves.toBeNull();
  });

  it("tells the page of a crash even when the engine cannot say why", async () => {
    fakeEngine("pixi");
    fakeBackend();
    const told: BoardNews[] = [];
    const { uncaught } = await start({ mode: "pixi", pixi }, (news) => told.push(news));
    const trap = new WebAssembly.RuntimeError("stack overflow");
    panicMessage.mockImplementationOnce(() => {
      throw trap;
    });
    uncaught.get("unhandledrejection")!({ reason: trap });
    expect(told).toEqual([
      { crashed: { message: "RuntimeError: stack overflow", stack: trap.stack } },
    ]);
  });

  it.each(["frame", "error", "unhandledrejection"])(
    "stops the loop and tells the page when the engine crashes in a %s",
    async (where) => {
      fakeEngine("pixi");
      const backend = fakeBackend();
      const told: BoardNews[] = [];
      const { tick, uncaught } = await start({ mode: "pixi", pixi }, (news) => told.push(news));
      const update = vi.spyOn((await engine()).glue.BevyApp.prototype, "update");

      // Drawing that fails is not the engine's crash, nor is another error.
      const other = new Error("lost context");
      backend.render.mockImplementationOnce(() => {
        throw other;
      });
      expect(tick).toThrow(other);
      const preventDefault = vi.fn();
      uncaught.get("error")!({ error: other, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(told).toEqual([]);

      const trap = new WebAssembly.RuntimeError("unreachable");
      if (where === "frame") {
        update.mockImplementationOnce(() => {
          throw trap;
        });
        expect(tick).toThrow(trap);
      } else uncaught.get(where)!({ error: trap, reason: trap, preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(where === "error" ? 1 : 0);
      expect(told).toEqual([
        { crashed: { message: "panicked at board.rs:12:5", stack: trap.stack } },
      ]);
      update.mockClear();
      tick();
      expect(update).not.toHaveBeenCalled();
    },
  );

  it("refuses an engine whose draw list nodes Pixi would misread", async () => {
    fakeEngine("pixi");
    fakeBackend();
    const { glue } = await engine();
    const layout = { ...editorFixture.layout, stride: editorFixture.layout.stride + 1 };
    vi.mocked(engine).mockResolvedValue({
      ...(await engine()),
      glue: { ...glue, drawNodeLayout: () => layout },
    } as never);
    await expect(start({ mode: "pixi", pixi })).rejects.toThrow(/layout changed/);
  });

  // Bevy draws where its build can, Pixi in its place where not, and a
  // comparing game keeps Pixi's frame to read and compares only with Bevy.
  it.each([
    ["bevy", "bevy", { mode: "bevy", bevy }, bevy, null],
    ["bevy", "pixi", { mode: "bevy", bevy }, null, { canvas: bevy, preserveDrawingBuffer: false }],
    [
      "compare",
      "bevy",
      { mode: "compare", pixi, bevy },
      bevy,
      { canvas: pixi, preserveDrawingBuffer: true },
    ],
    [
      "compare",
      "pixi",
      { mode: "compare", pixi, bevy },
      null,
      { canvas: pixi, preserveDrawingBuffer: true },
    ],
  ] as const)(
    "draws %s with the %s build",
    async (_mode, build, surfaces, engineCanvas, pixiDraws) => {
      const made = fakeEngine(build);
      fakeBackend();
      const { game } = await start(surfaces);
      const [canvas, , , options] = made[0]!;
      expect(canvas).toBe(engineCanvas);
      expect(options).toEqual({ drawList: pixiDraws !== null });
      if (pixiDraws) {
        expect(PixiBackend.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining(pixiDraws),
        );
      } else {
        expect(PixiBackend.create).not.toHaveBeenCalled();
      }
      const compared = surfaces.mode === "compare" && build === "bevy";
      expect((await game.parity()) !== null).toBe(compared);
    },
  );

  /** A comparing game whose comparison the test watches, and what it tells the page. */
  async function comparing() {
    const made = fakeEngine("bevy");
    fakeBackend();
    const comparison = { show: vi.fn(), hide: vi.fn(), attach: () => null };
    vi.mocked(compareFrames).mockReturnValueOnce(comparison as never);
    const told: BoardNews[] = [];
    const { game } = await start({ mode: "compare", pixi, bevy }, (news) => told.push(news));
    const said = made[0]![4] as (event: GameEvent) => void;
    return { game, comparison, said, told };
  }

  it("tells the page each board the engine takes, and hides the comparison as it does", async () => {
    const { game, comparison, said, told } = await comparing();
    said({ type: "NewDay", day: 3 } as GameEvent);
    await game.newReplay(new Uint8Array(), 1);
    expect(comparison.hide).toHaveBeenCalledOnce();
    // What the board on screen says once another is taken is the past.
    said({ type: "NewDay", day: 4 } as GameEvent);
    said({ type: "BoardOpened", generation: 1, keepView: false } as GameEvent);
    said({ type: "BoardView" } as GameEvent);
    expect(told).toEqual([
      { board: 0, events: [{ type: "NewDay", day: 3 }] },
      { asked: 1 },
      {
        board: 1,
        events: [{ type: "BoardOpened", generation: 1, keepView: false }, { type: "BoardView" }],
      },
    ]);
    expect(Math.max(...comparison.show.mock.invocationCallOrder)).toBeGreaterThan(
      Math.max(...comparison.hide.mock.invocationCallOrder),
    );
  });

  it("refuses a board numbered before one it took, which hides nothing", async () => {
    const { game, comparison, told } = await comparing();
    const { glue } = await engine();
    const previews = vi.spyOn(glue.BevyApp.prototype, "preview_map");
    const replays = vi.spyOn(glue.BevyApp.prototype, "new_replay");
    await game.loadMapPreview(7, 2);
    await expect(game.newReplay(new Uint8Array(), 1)).rejects.toThrow(/after a newer one/);
    await expect(game.loadMapPreview(8, 2)).rejects.toThrow(/after a newer one/);
    // Refused before the engine hears of it.
    expect(previews).toHaveBeenCalledExactlyOnceWith(7, 2);
    expect(replays).not.toHaveBeenCalled();
    expect(comparison.hide).toHaveBeenCalledOnce();
    expect(told).toEqual([{ asked: 2 }]);
  });

  it("hands the engine the tile of the action read, by its column, then its row", async () => {
    const { game } = await comparing();
    const shown = vi.spyOn((await engine()).glue.BevyApp.prototype, "review_show");
    await game.reviewShow(1, {}, { x: 3, y: 4 });
    await game.reviewShow(1, {}, null);
    expect(shown.mock.calls).toEqual([
      [1, {}, 3, 4],
      [1, {}, undefined, undefined],
    ]);
  });

  it("keeps the comparison of a match reloaded in place, and says it was taken", async () => {
    const { game, comparison, told } = await comparing();
    await game.loadLiveMatch({} as never, [], {}, "m1", 4, true, 2);
    expect(comparison.hide).not.toHaveBeenCalled();
    expect(told).toEqual([{ asked: 2 }]);
  });

  it("tells the page of no board the engine refused", async () => {
    const { game, comparison, told } = await comparing();
    const refused = new Error("not a replay");
    const { glue } = await engine();
    vi.spyOn(glue.BevyApp.prototype, "new_replay").mockImplementation(() => {
      throw refused;
    });
    await expect(game.newReplay(new Uint8Array(), 1)).rejects.toBe(refused);
    expect(comparison.hide).not.toHaveBeenCalled();
    expect(told).toEqual([]);
    // The number is free for the next board.
    await game.loadMapPreview(7, 1);
    expect(told).toEqual([{ asked: 1 }]);
  });
});
