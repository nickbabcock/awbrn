import { describe, expect, it } from "vitest";
import { premultiplyLinear } from "../draw_list/color.ts";
import type { SheetPixels } from "./sheet_loader.ts";
import { frameKey, TextureRegistry } from "./textures.ts";

function sheet(width: number, height: number, fill: number[]): SheetPixels {
  const premultiplied = new Uint8Array(width * height * 4);
  for (let i = 0; i < premultiplied.length; i += 4) premultiplied.set(fill, i);
  return { width, height, premultiplied };
}

describe("frameKey", () => {
  it("packs whole texels below 4096 apart", () => {
    expect(frameKey(0, 0, 1, 1)).not.toBe(frameKey(0, 0, 1, 2));
    expect(frameKey(1, 0, 0, 0)).not.toBe(frameKey(0, 4095, 0, 0));
    expect(frameKey(4095, 4095, 4095, 4095)).toBe(2 ** 48 - 1);
  });

  it("leaves out rects it cannot pack", () => {
    expect(frameKey(0.5, 0, 16, 16)).toBeUndefined();
    expect(frameKey(4096, 0, 16, 16)).toBeUndefined();
    expect(frameKey(-1, 0, 16, 16)).toBeUndefined();
  });
});

describe("TextureRegistry", () => {
  const sheets = new Map([["textures/tiles.png" as const, sheet(32, 16, [255, 128, 0, 128])]]);

  it("cuts each part of a sheet once", () => {
    const registry = new TextureRegistry(sheets);
    expect(registry.registerKey(1, "textures/tiles.png", "nearest")).toBe(true);
    const a = registry.get(1, 0, 0, 16, 16)!;
    expect(registry.get(1, 0, 0, 16, 16)).toBe(a);
    expect(registry.get(1, 16, 0, 16, 16)).not.toBe(a);
    expect(registry.get(1, 0.5, 0, 16, 16)).toBe(registry.get(1, 0.5, 0, 16, 16));
    expect(registry.frameCount(1)).toBe(3);
    expect(a.frame).toMatchObject({ x: 0, y: 0, width: 16, height: 16 });
    const whole = registry.get(1, 0, 0, 0, 0)!;
    expect(whole.frame).toMatchObject({ width: 32, height: 16 });
    expect(whole.source.format).toBe("rgba8unorm-srgb");
    expect(whole.source.alphaMode).toBe("premultiplied-alpha");
    expect(whole.source.scaleMode).toBe("nearest");
  });

  it("uploads a sheet's texels as they are, one copy for every filter", () => {
    const registry = new TextureRegistry(sheets);
    registry.registerKey(1, "textures/tiles.png", "nearest");
    registry.registerKey(2, "textures/tiles.png", "linear");
    const nearest = registry.get(1, 0, 0, 0, 0)!.source;
    const linear = registry.get(2, 0, 0, 0, 0)!.source;
    expect(nearest).not.toBe(linear);
    expect(nearest.resource).toBe(sheets.get("textures/tiles.png")!.premultiplied);
    expect(linear.resource).toBe(nearest.resource);
  });

  it("premultiplies pixels made in memory in linear light", () => {
    const registry = new TextureRegistry(sheets);
    registry.registerPixels(4, 1, 1, "nearest", Uint8Array.of(255, 128, 0, 128));
    const texels = registry.get(4, 0, 0, 0, 0)!.source.resource as Uint8Array;
    expect([...texels]).toEqual([...premultiplyLinear(Uint8Array.of(255, 128, 0, 128))]);
  });

  it("keeps a sheet's source across a reset, and drops its parts", () => {
    const registry = new TextureRegistry(sheets);
    registry.registerKey(1, "textures/tiles.png", "nearest");
    const part = registry.get(1, 0, 0, 16, 16)!;
    const source = part.source;
    const revision = registry.revision;
    registry.reset();
    expect(registry.get(1, 0, 0, 16, 16)).toBeUndefined();
    expect(part.destroyed).toBe(true);
    expect(source.destroyed).toBe(false);
    expect(registry.revision).toBeGreaterThan(revision);
    registry.registerKey(3, "textures/tiles.png", "nearest");
    expect(registry.get(3, 0, 0, 0, 0)!.source).toBe(source);
  });

  it("refuses a sheet that failed to load", () => {
    const registry = new TextureRegistry(sheets);
    expect(registry.registerKey(2, "textures/units.png", "nearest")).toBe(false);
    expect(registry.get(2, 0, 0, 0, 0)).toBeUndefined();
  });

  it("updates pixels sent again at the same size in place", () => {
    const registry = new TextureRegistry(sheets);
    registry.registerPixels(4, 1, 1, "linear", Uint8Array.of(255, 255, 255, 255));
    const part = registry.get(4, 0, 0, 1, 1)!;
    const revision = registry.revision;
    registry.registerPixels(4, 1, 1, "nearest", Uint8Array.of(0, 0, 0, 0));
    expect(registry.get(4, 0, 0, 1, 1)).toBe(part);
    expect(part.destroyed).toBe(false);
    expect(registry.revision).toBe(revision);
    expect([...(part.source.resource as Uint8Array)]).toEqual([0, 0, 0, 0]);
    expect(part.source.scaleMode).toBe("nearest");
  });

  it("rebuilds pixels sent again at a new size", () => {
    const registry = new TextureRegistry(sheets);
    registry.registerPixels(4, 1, 1, "linear", new Uint8Array(4));
    const part = registry.get(4, 0, 0, 1, 1)!;
    const source = part.source;
    const revision = registry.revision;
    registry.registerPixels(4, 2, 1, "linear", new Uint8Array(8));
    expect(part.destroyed).toBe(true);
    expect(source.destroyed).toBe(true);
    expect(registry.get(4, 0, 0, 0, 0)!.frame.width).toBe(2);
    expect(registry.revision).toBeGreaterThan(revision);
  });
});
