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
      captureParity: async () => ({ frame: 1, bevy, pixi }),
    } as unknown as GameRunner;
    const uninstall = installParityGlobal(runner);
    await expect(window.__awbrnParity!.capture({ frames: true })).rejects.toThrow("no PNG");
    expect(bevy.close).toHaveBeenCalledOnce();
    expect(pixi.close).toHaveBeenCalledOnce();
    uninstall();
  });
});
