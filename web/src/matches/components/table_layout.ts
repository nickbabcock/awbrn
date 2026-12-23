/**
 * How a board's table is laid out: the canvas box and the scale the board
 * opens at. The page measures the table; this decides the rest.
 */

import { BOARD_LINE_PX } from "#/themes/boardLine.ts";
import { OPENING_SCALE, TILE_PX } from "#/matches/components/tile_anchor.ts";

/** `fill`: the box is the whole table, and the engine picks the opening. */
export type TableMode = "pending" | "box" | "fill";

export interface TableLayout {
  mode: TableMode;
  /** The scale the board opens at. */
  scale: number;
  /**
   * The canvas box, a whole number of device pixels each way that layout
   * holds exactly (`DeviceGrid`), or null to fill the table. The table moves it onto the
   * device pixel grid (`BoardTable`).
   */
  box: { width: number; height: number } | null;
}

/**
 * The table as measured: its size, and where it starts on the page. Only the
 * size shapes the layout; a table that moves is laid out again so the box is
 * moved back onto the device pixel grid.
 */
export interface TableMeasure {
  width: number;
  height: number;
  left: number;
  top: number;
}

/**
 * The device pixel grid a box is sized on: the pixel ratio, and the device
 * pixel counts a length can take, `step` apart.
 *
 * Chrome on a scaled screen lays out in 64ths of a device pixel, so every
 * whole count is held exactly and `step` is 1. WebKit, and Chrome under an
 * emulated pixel ratio, lay out in 64ths of a CSS pixel: at a ratio of 1.25,
 * 828 device pixels is 662.4 CSS pixels, held as 662.390625, and the canvas
 * is resampled. There only some counts are held exactly (a multiple of 5 at
 * 1.25, of 3 at 1.5, of 7 at 1.75); `cssUnitStep` finds that multiple.
 */
export interface DeviceGrid {
  ratio: number;
  step: number;
}

/** A grid of every whole device pixel. */
export function deviceGrid(ratio: number): DeviceGrid {
  return { ratio, step: 1 };
}

/** Layout units per CSS pixel where layout counts in CSS pixels. */
const CSS_LAYOUT_UNITS = 64;
/** The largest step looked for; a ratio with none this small gets 1. */
const STEP_MOST = 16;

/**
 * The fewest device pixels a length laid out in 64ths of a CSS pixel holds
 * exactly at `ratio`, or 1 where no small count does.
 */
export function cssUnitStep(ratio: number): number {
  for (let step = 1; step <= STEP_MOST; step += 1) {
    const units = (step / ratio) * CSS_LAYOUT_UNITS;
    if (Math.abs(units - Math.round(units)) < 1e-6) return step;
  }
  return 1;
}

/** The longest CSS length up to `css` that lands on the grid. */
export function floorToDevice(css: number, grid: DeviceGrid): number {
  return (Math.floor((css * grid.ratio + 1e-6) / grid.step) * grid.step) / grid.ratio;
}

/** The shortest CSS length from `css` up that lands on the grid. */
export function ceilToDevice(css: number, grid: DeviceGrid): number {
  return (Math.ceil((css * grid.ratio - 1e-6) / grid.step) * grid.step) / grid.ratio;
}

/**
 * The board's frame line at `ratio`, in CSS pixels: `BOARD_LINE_PX` rounded up
 * to whole device pixels. The engine draws the frame around the map this wide
 * (`frame_line`), and leaves this much room for it on every side.
 */
export function frameLine(ratio: number): number {
  return Math.max(Math.ceil(BOARD_LINE_PX * ratio - 1e-3), 1) / ratio;
}

/** The furthest a desktop board opens: the engine's own zoom limit. */
const MAX_OPENING_SCALE = 4;
/** The largest scale a board opens at with some of its height out of view. */
const MAX_CROPPED_SCALE = 3;
/**
 * How much of the map's height is enough to open on. A board that slides a
 * few rows is better read large than whole and small.
 */
const ENOUGH_HEIGHT = 0.75;

/** The map as it is drawn at `scale`: the row its tallest tiles reach into, and the frame. */
function drawnSize(map: { width: number; height: number }, scale: number, line: number) {
  const tile = TILE_PX * scale;
  return { width: map.width * tile + 2 * line, height: (map.height + 1) * tile + 2 * line };
}

/**
 * The scale a desktop board opens at: the largest that shows the map's whole
 * width and most of its height, from 2x to 4x. Past 3x the whole height must
 * show too. It rises in steps that draw each map pixel on a whole number of
 * device pixels, so the art keeps its hard edges.
 */
export function openingScale(
  table: { width: number; height: number },
  map: { width: number; height: number },
  pixelRatio: number,
): number {
  const line = frameLine(pixelRatio);
  // The engine rests only on whole device pixels per map pixel: 2x at the
  // nearest one, halves up, and 4x at the one at or below it.
  const least = Math.max(Math.round(OPENING_SCALE * pixelRatio), 1);
  const most = Math.max(Math.floor(MAX_OPENING_SCALE * pixelRatio + 1e-6), 1);
  for (let step = most; step > least; step -= 1) {
    const scale = step / pixelRatio;
    const drawn = drawnSize(map, scale, line);
    const share = scale <= MAX_CROPPED_SCALE ? ENOUGH_HEIGHT : 1;
    if (drawn.width <= table.width && drawn.height * share <= table.height) return scale;
  }
  return least / pixelRatio;
}

/**
 * The layout of a measured table: `min(table, map at the opening scale)` per
 * axis, the map with the frame's line on every side, on the device pixel
 * grid.
 */
export function tableLayout(
  table: TableMeasure,
  map: { width: number; height: number },
  grid: DeviceGrid,
): TableLayout {
  const scale = openingScale(table, map, grid.ratio);
  const drawn = drawnSize(map, scale, frameLine(grid.ratio));
  // A box a fraction of a pixel short of the map would crop it.
  const width = Math.min(floorToDevice(table.width, grid), ceilToDevice(drawn.width, grid));
  const height = Math.min(floorToDevice(table.height, grid), ceilToDevice(drawn.height, grid));
  return { mode: "box", scale, box: { width, height } };
}

/**
 * The whole table, trimmed to the device pixel grid. The engine picks the
 * opening, so `scale` is only a guess.
 */
export function fillTableLayout(table: TableMeasure, grid: DeviceGrid): TableLayout {
  return {
    mode: "fill",
    scale: OPENING_SCALE,
    box: { width: floorToDevice(table.width, grid), height: floorToDevice(table.height, grid) },
  };
}
