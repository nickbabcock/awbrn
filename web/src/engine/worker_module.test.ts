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
    drain_draw_list() {
      const { drain, memory: drained } = frames[Math.min(this.#next++, frames.length - 1)]!;
      memory.buffer = drained.buffer;
      return drain;
    }
  }
  vi.mocked(engine).mockResolvedValue({
    build,
    glue: { BevyApp, drawNodeLayout: () => editorFixture.layout },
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

async function start(surfaces: GameSurfaces) {
  const ticks: (() => void)[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => ticks.push(callback));
  const game = await createGame(
    surfaces,
    { width: 64, height: 32, scaleFactor: 1 },
    new Map(),
    { buffer: new SharedArrayBuffer(64 + 8 * 32), capacity: 8 },
    () => {},
  );
  return { game, tick: () => ticks.shift()!() };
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

  it("shows the comparison of a board opened as an archive asked for before it was read", async () => {
    const made = fakeEngine("bevy");
    fakeBackend();
    const comparison = { show: vi.fn(), hide: vi.fn(), attach: () => null };
    vi.mocked(compareFrames).mockReturnValueOnce(comparison as never);
    let read!: (file: File) => void;
    vi.stubGlobal(
      "FileSystemFileHandle",
      class {
        getFile = () => new Promise<File>((resolve) => (read = resolve));
      },
    );
    const { game } = await start({ mode: "compare", pixi, bevy });
    const said = made[0]![4] as (event: GameEvent) => void;

    const archive = game.newReplay(new FileSystemFileHandle(), 1);
    await game.loadMapPreview(7, 2);
    said({ type: "BoardView" } as GameEvent);
    read({ arrayBuffer: async () => new ArrayBuffer(0) } as File);
    await archive;
    const last = (spy: typeof comparison.show) => Math.max(...spy.mock.invocationCallOrder);
    expect(last(comparison.show)).toBeGreaterThan(last(comparison.hide));
  });

  it("shows the comparison of a match reloaded in place after an archive asked for before it was read", async () => {
    const made = fakeEngine("bevy");
    fakeBackend();
    const comparison = { show: vi.fn(), hide: vi.fn(), attach: () => null };
    vi.mocked(compareFrames).mockReturnValueOnce(comparison as never);
    let read!: (file: File) => void;
    vi.stubGlobal(
      "FileSystemFileHandle",
      class {
        getFile = () => new Promise<File>((resolve) => (read = resolve));
      },
    );
    const { game } = await start({ mode: "compare", pixi, bevy });
    const said = made[0]![4] as (event: GameEvent) => void;

    const archive = game.newReplay(new FileSystemFileHandle(), 1);
    // Kept on the page at its view, the reload hides nothing.
    await game.loadLiveMatch({} as never, [], {}, true, 2);
    expect(comparison.hide).not.toHaveBeenCalled();
    said({ type: "BoardView" } as GameEvent);
    read({ arrayBuffer: async () => new ArrayBuffer(0) } as File);
    await archive;
    const last = (spy: typeof comparison.show) => Math.max(...spy.mock.invocationCallOrder);
    expect(last(comparison.show)).toBeGreaterThan(
      Math.max(0, ...comparison.hide.mock.invocationCallOrder),
    );
  });
});
