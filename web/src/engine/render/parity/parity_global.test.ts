import { afterEach, describe, expect, it, vi } from "vitest";
import type { GameRunner } from "../../game_runner.ts";
import { installParityGlobal } from "./parity_global.ts";

describe("installParityGlobal", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is taken away by its runner, but not from a runner that took it since", () => {
    vi.stubGlobal("window", {});
    const first = {} as GameRunner;
    const second = {} as GameRunner;
    const uninstallFirst = installParityGlobal(first);
    expect(window.__awbrnParity?.runner).toBe(first);

    const uninstallSecond = installParityGlobal(second);
    uninstallFirst();
    expect(window.__awbrnParity?.runner).toBe(second);
    uninstallSecond();
    expect(window.__awbrnParity).toBeUndefined();
  });

  it("closes a report's images though they fail to convert", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return { drawImage: () => {} };
        }
        convertToBlob() {
          return Promise.reject(new Error("no PNG"));
        }
      },
    );
    const image = () => ({ width: 2, height: 1, close: vi.fn() }) as unknown as ImageBitmap;
    const bevy = image();
    const pixi = image();
    const runner = {
      parityControl: async () => ({
        capture: async () => ({ report: { frame: 1 }, images: { bevy, pixi } }),
      }),
    } as unknown as GameRunner;
    const uninstall = installParityGlobal(runner);
    await expect(window.__awbrnParity!.capture({ frames: true })).rejects.toThrow("no PNG");
    expect(bevy.close).toHaveBeenCalledOnce();
    expect(pixi.close).toHaveBeenCalledOnce();
    uninstall();
  });

  it("steps with the debug tools, and compares only a game that compares", async () => {
    vi.stubGlobal("window", {});
    const debug = { stepFrames: vi.fn(async () => {}) };
    const report = { frame: 3, differing: 0 };
    const parity = { stepAndCapture: vi.fn(async () => [{ report }]) };
    let comparing = true;
    const runner = {
      debug: async () => debug,
      parityControl: async () => (comparing ? parity : null),
    } as unknown as GameRunner;
    const uninstall = installParityGlobal(runner);
    const api = window.__awbrnParity!;

    await expect(api.stepFrames(2, { frameTime: 0.5 })).resolves.toEqual([]);
    expect(debug.stepFrames).toHaveBeenCalledWith(2, { frameTime: 0.5 });
    await expect(api.stepFrames(1, { capture: { heatmap: "over" } })).resolves.toEqual([report]);
    expect(parity.stepAndCapture).toHaveBeenCalledWith(1, { heatmap: "over" });
    expect(debug.stepFrames).toHaveBeenCalledOnce();

    comparing = false;
    await expect(api.parity()).resolves.toBeNull();
    await expect(api.stepFrames(1, { capture: true })).rejects.toThrow("?renderer=compare");
    expect(parity.stepAndCapture).toHaveBeenCalledOnce();
    uninstall();
  });
});
