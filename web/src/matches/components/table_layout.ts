/**
 * How a board's table is laid out: the canvas box, where it sits, and the
 * columns beside it. The page measures the table; this decides the rest.
 */

import { BOARD_LINE_PX } from "#/themes/boardLine.ts";

export type TableMode = "pending" | "dock" | "gather" | "none" | "phone";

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
  /** The column width in gather mode. */
  columnWidth: number;
  /** Where the docked columns start, level with the board's first tile row. */
  columnTop: number;
}

/** A margin narrower than this holds no column. */
const COLUMN_MIN = 212;
const COLUMN_MAX = 240;
const TABLE_INSET = 12;

/** A table before it is measured, or before its map is known. */
export const OPENING_LAYOUT = {
  box: null,
  columnWidth: 0,
  columnTop: TABLE_INSET,
} as const;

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

/**
 * The layout of a measured table: `min(table, map at the opening scale)` per
 * axis, the map with the frame's line on every side, on the device pixel
 * grid, and the mode the spare width picks.
 *
 * `tile` is a tile's side at `scale`, in CSS pixels.
 */
export function tableLayout(
  table: TableMeasure,
  map: { width: number; height: number },
  tile: number,
  scale: number,
  grid: DeviceGrid,
): TableLayout {
  // The engine draws the board's frame around the map, so it is boxed.
  const line = frameLine(grid.ratio);
  const mapWidth = map.width * tile + 2 * line;
  // The overhang row above the first tile row is drawn, so it is boxed.
  const mapHeight = (map.height + 1) * tile + 2 * line;
  // A box a fraction of a pixel short of the map would crop it.
  const width = Math.min(floorToDevice(table.width, grid), ceilToDevice(mapWidth, grid));
  const height = Math.min(floorToDevice(table.height, grid), ceilToDevice(mapHeight, grid));
  const spare = table.width - width;
  const fitsHeight = mapHeight <= table.height;
  const columnTop = fitsHeight
    ? Math.round((table.height - height) / 2 + line + tile)
    : TABLE_INSET;
  const mode: TableMode =
    spare / 2 >= COLUMN_MIN ? "dock" : spare >= COLUMN_MIN ? "gather" : "none";
  return {
    mode,
    scale,
    box: { width, height },
    columnWidth: Math.min(spare - 40, COLUMN_MAX),
    columnTop,
  };
}

/**
 * A phone's box: the whole table, trimmed to the device pixel grid. The engine
 * picks the phone's opening, so `scale` is only a guess.
 */
export function phoneTableLayout(
  table: TableMeasure,
  scale: number,
  grid: DeviceGrid,
): TableLayout {
  const width = floorToDevice(table.width, grid);
  const height = floorToDevice(table.height, grid);
  return {
    ...OPENING_LAYOUT,
    mode: "phone",
    scale,
    box: { width, height },
  };
}
