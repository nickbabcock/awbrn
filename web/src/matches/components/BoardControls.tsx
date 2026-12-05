import { Text } from "@astryxdesign/core/Text";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { create } from "zustand";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconBack, IconKeyboard, IconMinus, IconPlus, IconWholeMap } from "#/ui/icons.tsx";
import { openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import type { BoardView, TileRect } from "#/wasm/awbrn_wasm.js";
import {
  cssUnitStep,
  deviceGrid,
  OPENING_LAYOUT,
  phoneTableLayout,
  tableLayout,
  type DeviceGrid,
  type TableLayout,
  type TableMeasure,
} from "#/matches/components/table_layout.ts";
import {
  followBoardView,
  openWholeMap,
  SCALE_EPSILON,
  WHOLE_MAP_CLOSED,
  type WholeMapState,
} from "#/matches/components/whole_map.ts";

/** A tile is 16 map pixels; the camera opens at 2x, so 32 CSS px. */
export const TILE_PX = 16;
export const OPENING_SCALE = 2;
/** The furthest a desktop board opens: the engine's own zoom limit. */
const MAX_OPENING_SCALE = 4;

/** How much of the board the camera shows, read from the engine's `BoardView`. */
export function useBoardView() {
  const bv = useGameStore((state) => state.boardView);
  if (bv === null) {
    return { bv, canZoomIn: true, canZoomOut: true, mapFits: false };
  }
  return {
    bv,
    canZoomIn: bv.scale < bv.maxScale - SCALE_EPSILON,
    canZoomOut: bv.scale > bv.fitScale + SCALE_EPSILON,
    /** True while every tile of the map is inside the canvas. */
    mapFits: viewHoldsMap(bv),
  };
}

/**
 * The board's map size in tiles, or null before the engine reports a view.
 * Unlike `useBoardView`, a page that reads only this is not drawn again for
 * every camera frame.
 */
export function useBoardMap(): { width: number; height: number } | null {
  const width = useGameStore((state) => state.boardView?.map.width ?? null);
  const height = useGameStore((state) => state.boardView?.map.height ?? null);
  return useMemo(
    () => (width === null || height === null ? null : { width, height }),
    [width, height],
  );
}

/** True while every tile of the map is inside the canvas; read once per change. */
export function useMapFits(): boolean {
  return useGameStore((state) => state.boardView !== null && viewHoldsMap(state.boardView));
}

/** The board's scale, or null before the engine reports a view. */
export function useBoardScale(): number | null {
  return useGameStore((state) => state.boardView?.scale ?? null);
}

/** The scale the whole map fits the board at, or null before a view. */
export function useBoardFitScale(): number | null {
  return useGameStore((state) => state.boardView?.fitScale ?? null);
}

/** True once the engine has reported its first view of the board. */
export function useHasBoardView(): boolean {
  return useGameStore((state) => state.boardView !== null);
}

function viewHoldsMap(bv: BoardView): boolean {
  const { map, view } = bv;
  // The overhang row above the first tile row is not map; half a tile of slack
  // keeps a snapped camera from reading as cropped.
  return (
    view.x <= 0.5 &&
    view.y <= 0.5 &&
    view.x + view.width >= map.width - 0.5 &&
    view.y + view.height >= map.height - 0.5
  );
}

/**
 * The whole-map view a player opened, and the view they left to open it. It is
 * shared by the desktop keys and the phone view key, so the two never disagree
 * about which way the toggle goes.
 */
interface WholeMapStore extends WholeMapState {
  set: (next: WholeMapState) => void;
  follow: (bv: BoardView | null) => void;
}

const useWholeMapStore = create<WholeMapStore>((set) => ({
  ...WHOLE_MAP_CLOSED,
  set: (next) => set(next),
  follow: (bv) =>
    set((state) => {
      const current = { left: state.left, awaitingFit: state.awaitingFit };
      const next = followBoardView(current, bv);
      return next === current ? state : next;
    }),
}));

/**
 * Whole map, and back. `fitBoard` saves the view the engine had, `restoreView`
 * goes back to it; a zoom by any other means leaves the whole map without a
 * way back, so the saved view is dropped then (see `followBoardView`).
 */
export function useWholeMap(runner: GameRunner) {
  const left = useWholeMapStore((state) => state.left);
  const setWhole = useWholeMapStore((state) => state.set);
  const follow = useWholeMapStore((state) => state.follow);
  const view = useBoardView();
  const bv = view.bv;

  useEffect(() => {
    follow(bv);
  }, [bv, follow]);

  const isWhole = left !== null;
  const open = useCallback(() => {
    if (bv === null) return;
    setWhole(openWholeMap(bv.view));
    void runner.fitBoard().catch((error: unknown) => {
      console.error("Error showing the whole map:", error);
      setWhole(WHOLE_MAP_CLOSED);
    });
  }, [bv, runner, setWhole]);
  const back = useCallback(() => {
    setWhole(WHOLE_MAP_CLOSED);
    void runner.restoreView().catch((error: unknown) => {
      console.error("Error returning from the whole map:", error);
    });
  }, [runner, setWhole]);

  return {
    back,
    /** The view outline to draw over the whole map. */
    left,
    isWhole,
    /**
     * Nothing to open while the whole map is already in view, or while the
     * board is at the whole map's scale, which may leave out a strip at the
     * edges to show the map larger.
     */
    isAvailable: isWhole || (bv !== null && !view.mapFits && view.canZoomOut),
    open,
    toggle: isWhole ? back : open,
  };
}

/** `2×`, `2.5×`, `0.84×`: the scale as the player reads it. */
export function formatScale(scale: number): string {
  const rounded = Math.round(scale * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2).replace(/0$/, "")}×`;
}

/** The board keys: zoom out, the scale, zoom in, then the whole map. */
export function BoardKeys({ runner }: { runner: GameRunner }) {
  const view = useBoardView();
  const whole = useWholeMap(runner);
  const scale = view.bv?.scale ?? OPENING_SCALE;
  // The engine owns the zoom stops and reports where it lands in `scale`.
  const zoom = (steps: number) => {
    void runner.zoomStep(steps).catch((error: unknown) => {
      console.error("Error zooming the board:", error);
    });
  };

  return (
    <HStack as="span" aria-label="Board view" role="group" xstyle={styles.keys}>
      <HStack as="span" xstyle={[styles.frame, styles.zoomGroup]}>
        <Button
          icon={<Icon icon={IconMinus} />}
          isDisabled={!view.canZoomOut}
          isIconOnly
          label="Zoom out"
          onClick={() => zoom(-1)}
          tooltip="Zoom out (-)"
          variant="ghost-on-ink"
          xstyle={styles.key}
        />
        <HStack as="span" aria-hidden="true" xstyle={[figureStyles.figure, styles.readout]}>
          {formatScale(scale)}
        </HStack>
        <Button
          icon={<Icon icon={IconPlus} />}
          isDisabled={!view.canZoomIn}
          isIconOnly
          label="Zoom in"
          onClick={() => zoom(1)}
          tooltip="Zoom in (=)"
          variant="ghost-on-ink"
          xstyle={styles.key}
        />
      </HStack>
      <Button
        aria-pressed={whole.isWhole}
        icon={<Icon icon={IconWholeMap} />}
        isDisabled={!whole.isAvailable}
        isIconOnly
        label={whole.isWhole ? "Back to the view you left" : "Whole map"}
        onClick={whole.toggle}
        tooltip={
          whole.isAvailable
            ? whole.isWhole
              ? "Back"
              : "Whole map"
            : "Zoomed out as far as the map goes"
        }
        variant="ghost-on-ink"
        xstyle={[styles.key, styles.frame, whole.isWhole && styles.wholeOn]}
      />
      <Button
        aria-haspopup="dialog"
        icon={<Icon icon={IconKeyboard} />}
        isIconOnly
        aria-keyshortcuts="?"
        label="Keys"
        onClick={openKeysHelp}
        tooltip="Keys (?)"
        variant="ghost-on-ink"
        xstyle={[styles.key, styles.frame]}
      />
    </HStack>
  );
}

/**
 * The locator: the map's small picture with the camera's view drawn on it.
 * Press or drag to move the view there; the arrow keys move the view a quarter
 * of itself (Shift: a whole view). Shown only while the map is cropped.
 */
export function Locator({
  mapName,
  runner,
  src,
}: {
  mapName: string;
  runner: GameRunner;
  src: string;
}) {
  const view = useBoardView();
  const pictureRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef(false);
  const bv = view.bv;
  if (bv === null || view.mapFits) return null;

  const { map } = bv;
  const rect = clampRect(bv.view, map.width, map.height);
  const centerOn = (x: number, y: number, ease: boolean) => {
    const tile = {
      x: Math.min(Math.max(Math.floor(x), 0), map.width - 1),
      y: Math.min(Math.max(Math.floor(y), 0), map.height - 1),
    };
    void runner.centerOn(tile, ease).catch((error: unknown) => {
      console.error("Error moving the board view:", error);
    });
  };
  const move = (event: PointerEvent<HTMLButtonElement>, ease: boolean) => {
    const bounds = pictureRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0) return;
    centerOn(
      ((event.clientX - bounds.left) / bounds.width) * map.width,
      ((event.clientY - bounds.top) / bounds.height) * map.height,
      ease,
    );
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = LOCATOR_KEY_STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const share = event.shiftKey ? 1 : 0.25;
    const dx = Math.max(Math.round(bv.view.width * share), 1) * step.x;
    const dy = Math.max(Math.round(bv.view.height * share), 1) * step.y;
    centerOn(rect.x + rect.width / 2 + dx, rect.y + rect.height / 2 + dy, true);
  };
  const first = { x: Math.floor(rect.x) + 1, y: Math.floor(rect.y) + 1 };
  const last = {
    x: Math.min(Math.ceil(rect.x + rect.width), map.width),
    y: Math.min(Math.ceil(rect.y + rect.height), map.height),
  };

  return (
    <figure {...stylex.props(styles.frame, styles.locator)}>
      <button
        aria-description={`Showing columns ${first.x} to ${last.x}, rows ${first.y} to ${last.y}. Arrow keys move the view.`}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        aria-label={`${mapName} locator`}
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = true;
          move(event, true);
        }}
        onPointerMove={(event) => {
          if (dragRef.current) move(event, false);
        }}
        onPointerUp={() => {
          dragRef.current = false;
        }}
        onPointerCancel={() => {
          dragRef.current = false;
        }}
        ref={pictureRef}
        title="Move the view"
        type="button"
        {...stylex.props(styles.locatorMap, styles.locatorSize(map.width * 4, map.height * 4))}
      >
        <img alt="" draggable={false} src={src} {...stylex.props(styles.locatorImage)} />
        <Stack
          as="span"
          aria-hidden="true"
          xstyle={[
            styles.locatorView,
            styles.locatorRect(
              (rect.x / map.width) * 100,
              (rect.y / map.height) * 100,
              (rect.width / map.width) * 100,
              (rect.height / map.height) * 100,
            ),
          ]}
        />
      </button>
    </figure>
  );
}

/** Which way each arrow key moves the locator's view. */
const LOCATOR_KEY_STEPS: Record<string, { x: number; y: number }> = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};

function clampRect(rect: TileRect, width: number, height: number): TileRect {
  const x = Math.max(rect.x, 0);
  const y = Math.max(rect.y, 0);
  return {
    x,
    y,
    width: Math.max(Math.min(rect.x + rect.width, width) - x, 0),
    height: Math.max(Math.min(rect.y + rect.height, height) - y, 0),
  };
}

/**
 * The view the player left, outlined over the whole map, so they can see where
 * Back returns them. Only the part of it on the map is outlined: a view at the
 * map's edge also shows a strip past it, and a line around nothing there would
 * read as a stray mark.
 */
export function WholeMapOutline({ runner }: { runner: GameRunner }) {
  const whole = useWholeMap(runner);
  const bv = useBoardView().bv;
  if (!whole.isWhole || whole.left === null || bv === null) return null;
  const rect = clampRect(whole.left, bv.map.width, bv.map.height);
  if (rect.width === 0 || rect.height === 0) return null;
  const tile = TILE_PX * bv.scale;
  const left = (rect.x - bv.view.x) * tile;
  const top = (rect.y - bv.view.y) * tile;

  return (
    <Stack
      as="span"
      aria-hidden="true"
      xstyle={[styles.outline, styles.outlineAt(left, top, rect.width * tile, rect.height * tile)]}
    />
  );
}

/** The phone's one board key, at the end of the tile row: Whole map, then Back. */
export function ViewKey({ runner }: { runner: GameRunner }) {
  const whole = useWholeMap(runner);

  return (
    <Button
      aria-pressed={whole.isWhole}
      isDisabled={!whole.isAvailable}
      label={whole.isWhole ? "Back to the view you left" : "Whole map"}
      onClick={whole.toggle}
      variant="on-ink"
      xstyle={[styles.viewKey, whole.isWhole && styles.viewKeyOn]}
    >
      <Stack as="span" xstyle={styles.viewKeyBody}>
        <Icon icon={whole.isWhole ? IconBack : IconWholeMap} size="md" />
        <Text color="inherit" type="inherit" xstyle={styles.viewKeyLabel}>
          {whole.isWhole ? "Back" : "Whole map"}
        </Text>
      </Stack>
    </Button>
  );
}

const FIRST_TOUCH_KEY = "awbrn.board.firstTouchSeen";

/**
 * Once per device, a phone's tile row says how the board moves: "Drag to pan ·
 * pinch to zoom" with OK. Until then it holds `children` back.
 */
export function FirstTouchHint({ children }: { children: ReactNode }) {
  const [isShowing, setIsShowing] = useState(false);
  useEffect(() => {
    try {
      setIsShowing(window.localStorage.getItem(FIRST_TOUCH_KEY) === null);
    } catch {
      setIsShowing(false);
    }
  }, []);
  if (!isShowing) return <>{children}</>;
  return (
    <HStack as="span" role="status" xstyle={styles.hint}>
      <HStack as="span" xstyle={styles.hintText}>
        Drag to pan · pinch to zoom
      </HStack>
      <Button
        label="OK"
        onClick={() => {
          setIsShowing(false);
          try {
            window.localStorage.setItem(FIRST_TOUCH_KEY, "1");
          } catch {
            // A browser that keeps nothing shows the hint again next time.
          }
        }}
        variant="on-ink"
        xstyle={styles.hintKey}
      />
    </HStack>
  );
}

export type { TableLayout, TableMode } from "#/matches/components/table_layout.ts";

/**
 * The scale a desktop board opens at: 2x, or more while the whole map still
 * fits the table, up to 4x. It rises in steps that draw each map pixel on a
 * whole number of device pixels, so the art keeps its hard edges.
 */
export function openingScale(
  table: { width: number; height: number },
  map: { width: number; height: number },
  pixelRatio: number,
): number {
  const fit = Math.min(
    table.width / (map.width * TILE_PX),
    // The overhang row above the first tile row is drawn, so it is boxed.
    table.height / ((map.height + 1) * TILE_PX),
  );
  const stepped = Math.floor(fit * pixelRatio + 1e-6) / pixelRatio;
  // The engine rests only on whole device pixels per map pixel: 2x at the
  // nearest one, halves up, and 4x at the one at or below it.
  const least = Math.max(Math.round(OPENING_SCALE * pixelRatio), 1) / pixelRatio;
  const most = Math.max(Math.floor(MAX_OPENING_SCALE * pixelRatio + 1e-6), 1) / pixelRatio;
  return Math.min(Math.max(stepped, least), most);
}

const gridsByRatio = new Map<number, DeviceGrid>();

/**
 * The device pixel grid layout holds lengths on at `ratio` (`DeviceGrid`),
 * found once per ratio by laying out a probe a whole number of device pixels
 * wide and reading it back: a browser that lays out in CSS pixel units gives
 * back a little less.
 */
function deviceGridHere(ratio: number): DeviceGrid {
  const known = gridsByRatio.get(ratio);
  if (known) return known;
  const step = cssUnitStep(ratio);
  let grid = deviceGrid(ratio);
  if (step > 1) {
    // A measuring probe, never painted; its widths are the device pixel
    // counts under test, so they are set directly.
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;left:0;top:0;height:1px;visibility:hidden";
    document.body.appendChild(probe);
    // Some count in a run of `step` is not a multiple of it.
    for (let count = 801; count < 801 + step; count += 1) {
      probe.style.width = `${count / ratio}px`;
      if (Math.abs(probe.getBoundingClientRect().width * ratio - count) > 1e-3) {
        grid = { ratio, step };
        break;
      }
    }
    probe.remove();
  }
  gridsByRatio.set(ratio, grid);
  return grid;
}

/**
 * The canvas box is `min(table, map at the opening scale)` per axis, measured
 * at load and on resize, never on zoom. The spare width picks the table's
 * mode: a column on each side (dock), one column against the rail (gather), or
 * none.
 */
export function useTableLayout(
  tableRef: RefObject<HTMLElement | null>,
  map: { width: number; height: number } | null,
  isPhone: boolean,
): TableLayout {
  const [measure, setMeasure] = useState<(TableMeasure & { grid: DeviceGrid }) | null>(null);

  useEffect(() => {
    const table = tableRef.current;
    if (!table) return;
    const read = () => {
      const bounds = table.getBoundingClientRect();
      const next = {
        width: bounds.width,
        height: bounds.height,
        left: bounds.left + window.scrollX,
        top: bounds.top + window.scrollY,
        grid: deviceGridHere(window.devicePixelRatio || 1),
      };
      setMeasure((previous) =>
        previous &&
        previous.width === next.width &&
        previous.height === next.height &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.grid === next.grid
          ? previous
          : next,
      );
    };
    const observer = new ResizeObserver(read);
    observer.observe(table);
    // A page that reflows (a scrollbar comes or goes, a banner opens above)
    // moves the table without resizing it.
    observer.observe(document.documentElement);
    window.addEventListener("resize", read);
    // A window moved to a screen of another pixel ratio resizes nothing in
    // CSS pixels. A resolution query matches one ratio, so it is re-armed for
    // the new ratio each time it changes (as `dom_transport.ts` does).
    let ratioQuery: MediaQueryList | null = null;
    const watchRatio = () => {
      ratioQuery?.removeEventListener("change", onRatio);
      ratioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      ratioQuery.addEventListener("change", onRatio);
    };
    const onRatio = () => {
      read();
      watchRatio();
    };
    watchRatio();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", read);
      ratioQuery?.removeEventListener("change", onRatio);
    };
  }, [tableRef]);

  const opening = { ...OPENING_LAYOUT, scale: OPENING_SCALE };
  if (measure === null) return { ...opening, mode: isPhone ? "phone" : "pending" };
  if (isPhone) return phoneTableLayout(measure, OPENING_SCALE, measure.grid);
  if (map === null) return { ...opening, mode: "pending" };
  const scale = openingScale(measure, map, measure.grid.ratio);
  return tableLayout(measure, map, TILE_PX * scale, scale, measure.grid);
}

/**
 * Open each desktop board at the layout's scale, on what the engine opens it
 * on: the player's army in a match, else the middle of the table. Returns the
 * way back to that scale, which the page takes when the viewer's turn ends;
 * it keeps the view where the viewer left it. A phone keeps the engine's own
 * opening and its touch floor.
 */
export function useOpeningView(runner: GameRunner, layout: TableLayout, board: unknown) {
  const hasView = useGameStore((state) => state.boardView !== null);
  const scale = layout.mode === "phone" || layout.mode === "pending" ? null : layout.scale;
  const open = useCallback(() => {
    if (scale === null) return;
    void runner.openView(scale).catch((error: unknown) => {
      console.error("Error opening the board view:", error);
    });
  }, [runner, scale]);

  useEffect(() => {
    if (hasView) open();
  }, [board, hasView, open]);

  return open;
}

const styles = stylex.create({
  keys: {
    display: "flex",
    alignItems: "center",
    flexShrink: 0,
    gap: spacingVars["--spacing-1-5"],
  },
  frame: {
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.ink900,
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ink700}`,
  },
  zoomGroup: {
    display: "inline-flex",
    alignItems: "center",
  },
  key: {
    inlineSize: matchLayout.target,
    blockSize: matchLayout.target,
    minInlineSize: matchLayout.target,
    paddingInline: 0,
    color: awbrnVars.textOnInkStrong,
  },
  readout: {
    display: "inline-grid",
    placeItems: "center",
    minInlineSize: matchLayout.scaleReadout,
    paddingInline: spacingVars["--spacing-1"],
    blockSize: matchLayout.target,
    borderInlineColor: awbrnVars.ink700,
    borderInlineStyle: "solid",
    borderInlineWidth: borderVars["--border-width"],
    color: awbrnVars.textOnInkStrong,
    fontSize: matchType.figure,
    fontWeight: 600,
    letterSpacing: "-0.02em",
  },
  wholeOn: {
    backgroundColor: awbrnVars.ink100,
    color: awbrnVars.ink950,
  },
  // The well is the minimap and its padding, never the column's width.
  locator: {
    display: "grid",
    flexShrink: 0,
    justifyItems: "start",
    justifySelf: "start",
    alignSelf: "start",
    inlineSize: "fit-content",
    margin: 0,
    padding: spacingVars["--spacing-1-5"],
    maxInlineSize: "100%",
  },
  locatorMap: {
    position: "relative",
    display: "block",
    maxInlineSize: "100%",
    margin: 0,
    padding: 0,
    overflow: "hidden",
    borderStyle: "none",
    borderRadius: `calc(${radiusVars["--radius-inner"]} / 2)`,
    backgroundColor: "transparent",
    cursor: "pointer",
    touchAction: "none",
    outlineColor: awbrnVars.blueOnInk,
    outlineOffset: spacingVars["--spacing-0-5"],
    outlineStyle: {
      default: "none",
      ":focus-visible": "solid",
    },
    outlineWidth: spacingVars["--spacing-0-5"],
  },
  locatorSize: (width: number, height: number) => ({
    inlineSize: `${width}px`,
    aspectRatio: `${width} / ${height}`,
  }),
  locatorImage: {
    display: "block",
    inlineSize: "100%",
    blockSize: "100%",
    imageRendering: "pixelated",
    userSelect: "none",
  },
  locatorView: {
    position: "absolute",
    borderRadius: borderVars["--border-width"],
    boxShadow: `0 0 0 calc(1.5 * ${borderVars["--border-width"]}) ${awbrnVars.textOnInkStrong}, 0 0 0 100vmax ${matchLayout.locatorDim}`,
    pointerEvents: "none",
  },
  locatorRect: (x: number, y: number, width: number, height: number) => ({
    insetInlineStart: `${x}%`,
    insetBlockStart: `${y}%`,
    inlineSize: `${width}%`,
    blockSize: `${height}%`,
  }),
  outline: {
    position: "absolute",
    zIndex: 2,
    borderRadius: borderVars["--border-width"],
    boxShadow: `0 0 0 ${borderVars["--border-width"]} ${awbrnVars.ink950}, inset 0 0 0 ${spacingVars["--spacing-0-5"]} ${awbrnVars.textOnInkStrong}, inset 0 0 0 calc(3 * ${borderVars["--border-width"]}) ${awbrnVars.ink950}`,
    pointerEvents: "none",
  },
  outlineAt: (left: number, top: number, width: number, height: number) => ({
    insetInlineStart: `${left}px`,
    insetBlockStart: `${top}px`,
    inlineSize: `${width}px`,
    blockSize: `${height}px`,
  }),
  hint: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    flexGrow: 1,
    minInlineSize: 0,
  },
  hintText: {
    display: "flex",
    alignItems: "center",
    flexGrow: 1,
    blockSize: matchLayout.target,
    paddingInline: spacingVars["--spacing-3"],
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.ink850,
    color: awbrnVars.textOnInk,
    fontSize: matchType.small,
  },
  hintKey: {
    blockSize: matchLayout.target,
    minInlineSize: matchLayout.dockKeyWidth,
  },
  viewKey: {
    flexShrink: 0,
    marginInlineStart: "auto",
    inlineSize: matchLayout.rowHeight,
    minInlineSize: matchLayout.dockKeyWidth,
    blockSize: matchLayout.target,
    paddingInline: 0,
  },
  viewKeyOn: {
    backgroundColor: awbrnVars.sheet,
    color: awbrnVars.ink950,
  },
  viewKeyBody: {
    display: "grid",
    justifyItems: "center",
    gap: spacingVars["--spacing-0-5"],
  },
  viewKeyLabel: {
    fontSize: matchType.micro,
    fontWeight: 650,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
});
