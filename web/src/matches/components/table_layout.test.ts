import { describe, expect, it } from "vitest";
import {
  ceilToDevice,
  cssUnitStep,
  deviceGrid,
  floorToDevice,
  frameLine,
  phoneTableLayout,
  tableLayout,
  type DeviceGrid,
} from "./table_layout.ts";
import frameLines from "../../../test/fixtures/frame_line.json";

const map = { width: 25, height: 25 };
const at = (width: number, height: number, left = 0, top = 0) => ({ width, height, left, top });
/** Layout in 64ths of a CSS pixel, as WebKit and an emulated ratio do. */
const cssUnits = (ratio: number): DeviceGrid => ({ ratio, step: cssUnitStep(ratio) });

function deviceCount(css: number, ratio: number) {
  const count = css * ratio;
  expect(Math.abs(count - Math.round(count))).toBeLessThan(1e-9);
  return Math.round(count);
}

describe("tableLayout", () => {
  it("boxes a cropped axis in whole device pixels", () => {
    // The planner's 3:2 surface: 818 by 545.33 CSS pixels. The map is 800
    // wide, with the frame's two pixels each side.
    const layout = tableLayout(at(818, 545.328125, 125.5, 182.90625), map, 32, 2, deviceGrid(1));
    expect(layout.box).toEqual({ width: 804, height: 545 });
    expect(layout.mode).toBe("none");
  });

  it("puts a gathered column beside a box with room for one", () => {
    // 256.5 spare: a column, but not one each side, 40 narrower than the
    // spare. It is set level with the first tile row, a tile and the
    // frame's line below the top of the box, centered in 900.
    const layout = tableLayout(at(1060.5, 900, 0.25), map, 32, 2, deviceGrid(1));
    expect(layout).toMatchObject({ mode: "gather", columnWidth: 216.5, columnTop: 66 });
  });

  it.each(frameLines.lines)(
    "draws the frame $device device pixels wide at $ratio, as the engine does",
    ({ ratio, device }) => {
      expect(deviceCount(frameLine(ratio), ratio)).toBe(device);
    },
  );

  it.each([1, 1.25, 1.5, 1.75, 2])("leaves the frame's line on every side at %s", (ratio) => {
    // A 10 by 10 map at 2x is 320 by 352 with its overhang row; the frame's
    // line is 2 CSS pixels in whole device pixels.
    const line = frameLine(ratio);
    expect(deviceCount(line, ratio)).toBe(Math.ceil(2 * ratio - 1e-3));
    const { box } = tableLayout(
      at(2000, 2000),
      { width: 10, height: 10 },
      32,
      2,
      deviceGrid(ratio),
    );
    expect(box!.width).toBeGreaterThanOrEqual(320 + 2 * line);
    expect(box!.width).toBeLessThan(320 + 2 * line + 1 / ratio);
    expect(box!.height).toBeGreaterThanOrEqual(352 + 2 * line);
    expect(box!.height).toBeLessThan(352 + 2 * line + 1 / ratio);
  });

  it("never boxes the map a fraction of a pixel short", () => {
    const layout = tableLayout(at(2000, 2000), map, 33.333, 2.083, deviceGrid(1));
    expect(layout.box!.width).toBeGreaterThanOrEqual(25 * 33.333);
    expect(layout.box!.height).toBeGreaterThanOrEqual(26 * 33.333);
  });

  it.each([1.25, 1.5, 1.75, 2.625])("fills to the last device pixel at %s", (ratio) => {
    // Chrome on a scaled screen holds every whole device pixel count.
    const table = at(662.4, 708.8);
    const { width, height } = tableLayout(
      table,
      { width: 27, height: 21 },
      38.4,
      2.4,
      deviceGrid(ratio),
    ).box!;
    expect(deviceCount(width, ratio)).toBe(Math.floor(662.4 * ratio + 1e-6));
    expect(deviceCount(height, ratio)).toBe(Math.floor(708.8 * ratio + 1e-6));
  });

  it.each([1.25, 1.5, 1.75])(
    "holds the box exactly where layout counts CSS pixels, at %s",
    (ratio) => {
      // Replay 1362397 at 1024 wide: a 662.4 CSS pixel table at 1.25 is the
      // 828 device pixels layout cannot hold.
      const grid = cssUnits(ratio);
      for (const table of [at(662.4, 708.8), at(919.33, 708), at(1003.71, 655.1)]) {
        const { width, height } = tableLayout(
          table,
          { width: 27, height: 21 },
          38.4,
          2.4,
          grid,
        ).box!;
        for (const css of [width, height]) {
          expect(css * 64).toBe(Math.round(css * 64));
          expect(deviceCount(css, ratio) % grid.step).toBe(0);
        }
        expect(width).toBeLessThanOrEqual(table.width);
        expect(table.width - width).toBeLessThan(grid.step / ratio);
      }
    },
  );
});

describe("the device grid", () => {
  it("steps where layout counts 64ths of a CSS pixel", () => {
    expect([1, 1.25, 1.5, 1.75, 2, 3].map(cssUnitStep)).toEqual([1, 5, 3, 7, 1, 3]);
    // No small count is held exactly; every count is used.
    expect(cssUnitStep(1.1)).toBe(11);
    expect(cssUnitStep(1.3329999446868896)).toBe(1);
  });

  it("floors and ceils to the grid", () => {
    expect(floorToDevice(662.4, cssUnits(1.25))).toBe(660);
    expect(ceilToDevice(662.4, cssUnits(1.25))).toBe(664);
    expect(floorToDevice(662.4, deviceGrid(1.25))).toBe(662.4);
    expect(floorToDevice(919.5, deviceGrid(1))).toBe(919);
    expect(floorToDevice(456.66, deviceGrid(2))).toBe(456.5);
  });
});

describe("phoneTableLayout", () => {
  it("fills the table to the last whole device pixel", () => {
    const layout = phoneTableLayout(at(390, 456.66, 0, 120.4), 2, deviceGrid(2));
    expect(layout.mode).toBe("phone");
    expect(layout.box).toEqual({ width: 390, height: 456.5 });
  });

  it("fills a Pixel-class phone to its last device pixel", () => {
    // 411.43 by 731.43 CSS pixels at 2.625: 1080 by 1920 device pixels.
    const { width, height } = phoneTableLayout(
      at(411.4285714, 731.4285714),
      2,
      deviceGrid(2.625),
    ).box!;
    expect(deviceCount(width, 2.625)).toBe(1080);
    expect(deviceCount(height, 2.625)).toBe(1920);
  });

  it.each([1.25, 1.5, 1.75, 3])("holds a phone's box exactly in CSS units at %s", (ratio) => {
    const { width, height } = phoneTableLayout(at(390, 456.66), 2, cssUnits(ratio)).box!;
    for (const css of [width, height]) expect(css * 64).toBe(Math.round(css * 64));
  });
});
