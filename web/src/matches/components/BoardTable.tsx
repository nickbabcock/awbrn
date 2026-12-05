import { HStack, Stack } from "@astryxdesign/core/Stack";
import { radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useShallow } from "zustand/react/shallow";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type { RendererMode } from "#/engine/render/renderer_mode.ts";
import { BOARD_LINE_PX } from "#/themes/awbrnTheme.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import {
  boardCanvasMarker,
  matchLayout,
  matchType,
} from "#/matches/components/matchLayout.stylex.ts";
import { BoardMoment } from "#/matches/components/BoardMoment.tsx";
import { BoardAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";
import { onZoomAsked } from "#/matches/components/zoom_asks.ts";
import { MoveBudget, nextNudge, type Nudge } from "#/matches/components/device_grid_nudge.ts";
import {
  fadedSides,
  fadeLooks,
  sameSides,
  type BoardSide,
} from "#/matches/components/board_fades.ts";
import {
  TILE_PX,
  useBoardScale,
  useBoardViewFollower,
  useHasBoardView,
  type TableLayout,
} from "#/matches/components/BoardControls.tsx";
import { useGameStore } from "#/engine/store.ts";
import type { BoardView } from "#/wasm/awbrn_wasm.js";

/**
 * The ink table the board sits on, and the canvas box on it.
 *
 * The DOM sizes the box (`useTableLayout`): `min(table, map at the opening
 * scale)` per axis, in whole device pixels and on the device pixel grid.
 * The engine fills the box and centers the map in it. Each edge of the map
 * in the box wears a frame just outside it, with the overhang row above the
 * first tile row inside it; on each side where more map lies past the box,
 * the box fades into the table instead. While the board has the keyboard, the
 * box wears a focus ring.
 *
 * Desktop modes place the docked columns: `dock` puts `side` left of the board
 * and `locator` right of it; `gather` puts both in one column against the rail;
 * `none` shows no column (the page moves them to the rail). Every column
 * starts level with the board's first tile row. A phone fills the table.
 *
 * `overlay` holds what is drawn over the board (an order menu, a calculator
 * panel); it never takes a press from a tile.
 *
 * `waiting` names what the table is waiting on (the board, the archive) until
 * the engine reports its first view of the board. A phone says it in the tile
 * row instead. `isWaitingSaid` false shows it without announcing it, for a
 * wait the page already announces elsewhere.
 *
 * `notice` is a match notice for when the table has no mode yet, so no column
 * or View block to hold it (no board has come: a signed-out viewer, a refused
 * connection). It takes the board's place in the middle of the table, rather
 * than heading the rail. A phone says it in the tile row instead.
 */
export function BoardTable({
  canvasContainerRef,
  floating,
  layout,
  locator,
  map,
  nameOf,
  notice = null,
  overlay,
  runner,
  side,
  tableRef,
  waiting = null,
  isWaitingSaid = true,
  xstyle,
  yourSeat,
}: {
  canvasContainerRef: RefObject<HTMLDivElement | null>;
  /** A panel the player opened over the whole table (the calculator). */
  floating?: ReactNode;
  layout: TableLayout;
  locator?: ReactNode;
  map: { width: number; height: number } | null;
  /** What the page calls a seat, for the turn and power the board marks. */
  nameOf?: (playerId: number) => string | null;
  notice?: ReactNode;
  overlay?: ReactNode;
  /** The runner drawing the board, which says how it draws it. */
  runner: { readonly renderer: RendererMode };
  side?: ReactNode;
  tableRef: RefObject<HTMLDivElement | null>;
  waiting?: string | null;
  isWaitingSaid?: boolean;
  /** Where the table sits, when it is not a match frame's own table. */
  xstyle?: stylex.StyleXStyles;
  /** The viewer's seat, whose units the board reads as "yours". */
  yourSeat?: number | null;
}) {
  const { box, mode } = layout;
  const boxRef = useRef<HTMLDivElement>(null);
  const nudge = useDeviceGridNudge(boxRef);
  // A phone opens where the engine puts it, so nothing is framed before the
  // engine reports its view.
  const framedMap = mode === "phone" ? null : map;
  const hasBoardView = useHasBoardView();
  const hasColumns = mode === "dock" || mode === "gather";
  const isComparing = useIsComparing(runner);

  return (
    <Stack
      ref={tableRef}
      xstyle={[
        styles.table,
        mode === "dock" && styles.dock,
        mode === "gather" && box && styles.gather(box.width, layout.columnWidth),
        mode === "dock" && box && styles.dockColumns(box.width),
        xstyle,
      ]}
    >
      {hasColumns ? (
        <aside
          aria-label="View"
          {...stylex.props(
            styles.column,
            mode === "dock" ? styles.columnLeft : styles.columnGather,
            styles.columnTop(layout.columnTop),
          )}
        >
          {side}
          {mode === "gather" ? locator : null}
        </aside>
      ) : null}
      <Stack
        ref={boxRef}
        xstyle={[
          styles.boxWrap,
          box ? styles.boxSize(box.width, box.height) : styles.boxFill,
          mode === "gather" && styles.boxGather,
          mode === "dock" && styles.boxDock,
          (nudge.x !== 0 || nudge.y !== 0) && styles.nudge(nudge.x, nudge.y),
        ]}
      >
        <Stack xstyle={[boardCanvasMarker, styles.box]}>
          {/* Until the engine reports its view, the canvas may show a frame
              drawn before the board is (black); the table's ink shows
              instead. Transparent rather than hidden, so it keeps the keys. */}
          <Stack
            aria-busy={hasBoardView ? undefined : true}
            ref={canvasContainerRef}
            xstyle={[styles.canvasHost, !hasBoardView && styles.canvasHostWaiting]}
          />
          <BoardFades box={box} map={framedMap} scale={layout.scale} />
          <BoardMoment nameOf={nameOf} />
          {overlay}
        </Stack>
        {isComparing ? null : <BoardRing box={box} map={framedMap} scale={layout.scale} />}
        <Stack as="span" aria-hidden="true" xstyle={styles.focusRing} />
      </Stack>
      {mode === "dock" ? (
        <aside
          aria-label="Locator"
          {...stylex.props(styles.column, styles.columnRight, styles.columnTop(layout.columnTop))}
        >
          {locator}
        </aside>
      ) : null}
      {mode === "pending" && notice !== null ? (
        <Stack xstyle={styles.notice}>{notice}</Stack>
      ) : waiting !== null && !hasBoardView ? (
        <Waiting isSaid={isWaitingSaid} label={waiting} xstyle={styles.waiting} />
      ) : null}
      {floating}
      <BoardAnnouncer yourSeat={yourSeat} />
    </Stack>
  );
}

/**
 * How far to move the box so its edges land on device pixels, read from where
 * layout put it.
 *
 * Layout centers the box in the table in 64ths of a CSS pixel, which at most
 * pixel ratios falls between device pixels, and a canvas between them is
 * resampled. The box's own size is already a whole number of device pixels
 * (`tableLayout`), so moving its corner onto the grid puts every edge there.
 * Read after every render: anything that moves the table (a resize, a
 * scrollbar, a column) renders it again.
 */
function useDeviceGridNudge(ref: RefObject<HTMLElement | null>) {
  const [nudge, setNudge] = useState<Nudge>({ x: 0, y: 0 });
  const applied = useRef(nudge);
  applied.current = nudge;
  const [budget] = useState(() => new MoveBudget());
  // Read again when a move the budget refused is owed. A frame does not run in
  // a hidden tab, so the read waits until the tab is shown.
  const [, setRead] = useState(0);
  const reread = useRef<number | undefined>(undefined);
  useEffect(() => () => cancelAnimationFrame(reread.current ?? 0), []);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const next = nextNudge(
      { left: bounds.left + window.scrollX, top: bounds.top + window.scrollY },
      applied.current,
      window.devicePixelRatio || 1,
    );
    if (next === null || !budget.take()) return;
    if (budget.isFresh) {
      reread.current = requestAnimationFrame(() => {
        reread.current = undefined;
        if (budget.refill()) setRead((count) => count + 1);
      });
    }
    setNudge(next);
  });

  return nudge;
}

/**
 * What the table is waiting on, as the phone's tile row says it: nothing is
 * drawn over a tile the player may tap. Shown until the engine reports its
 * first view of the board.
 */
export function WaitingLine({ label }: { label: string }) {
  if (useHasBoardView()) return null;
  return <Waiting label={label} xstyle={styles.waitingLine} />;
}

function Waiting({
  isSaid = true,
  label,
  xstyle,
}: {
  isSaid?: boolean;
  label: string;
  xstyle: stylex.StyleXStyles;
}) {
  return (
    <HStack as="span" role={isSaid ? "status" : undefined} xstyle={xstyle}>
      <Stack as="span" aria-hidden="true" xstyle={styles.waitingDot} />
      {label}
    </HStack>
  );
}

/**
 * Where the map is drawn in the box, in box pixels, and the box itself.
 *
 * Until the page has sized the box (`box` is null), its size is read from the
 * engine's report of the view.
 */
function mapRect(
  bv: BoardView | null,
  measured: { width: number; height: number } | null,
  map: { width: number; height: number } | null,
  scale: number,
) {
  if (bv !== null) {
    const tile = TILE_PX * bv.scale;
    return {
      box: measured ?? { width: bv.view.width * tile, height: bv.view.height * tile },
      left: -bv.view.x * tile,
      top: -bv.view.y * tile,
      width: bv.map.width * tile,
      height: bv.map.height * tile,
      view: bv.view,
      map: bv.map,
    };
  }
  if (measured === null || map === null) return null;
  const box = measured;
  // Before the engine reports, the map is where it opens: centered with its
  // overhang row.
  const tile = TILE_PX * scale;
  const width = map.width * tile;
  const height = map.height * tile;
  const left = (box.width - width) / 2;
  const top = (box.height - height - tile) / 2 + tile;
  return {
    box,
    left,
    top,
    width,
    height,
    view: { x: -left / tile, y: -top / tile, width: box.width / tile, height: box.height / tile },
    map,
  };
}

const unchanging = () => () => {};

/**
 * Whether `runner` draws the board twice side by side, to compare the
 * renderers. The frame is laid round the map as one canvas draws it across
 * the whole box, so with two it would stand round neither. A page drawn on
 * the server draws one.
 */
function useIsComparing(runner: { readonly renderer: RendererMode }): boolean {
  return useSyncExternalStore(
    unchanging,
    () => runner.renderer === "compare",
    () => false,
  );
}

function BoardRing({
  box: measured,
  map,
  scale,
}: {
  box: { width: number; height: number } | null;
  map: { width: number; height: number } | null;
  scale: number;
}) {
  const hasRect = useGameStore(
    (state) => state.boardView !== null || (measured !== null && map !== null),
  );
  const isAway = useFrameAway();
  const ringRef = useRef<HTMLSpanElement>(null);
  // The ring last placed with every side cut, which shows none of it.
  const cutRingRef = useRef<HTMLSpanElement | null>(null);
  const boxWidth = measured?.width;
  const boxHeight = measured?.height;
  const mapWidth = map?.width;
  const mapHeight = map?.height;
  // The frame follows the camera, so it is placed straight onto the page in
  // the frame the view changed in, rather than drawn again for each one.
  const place = useCallback(
    (bv: BoardView | null) => {
      const ring = ringRef.current;
      const rect = mapRect(
        bv,
        boxWidth === undefined || boxHeight === undefined
          ? null
          : { width: boxWidth, height: boxHeight },
        mapWidth === undefined || mapHeight === undefined
          ? null
          : { width: mapWidth, height: mapHeight },
        scale,
      );
      if (ring === null || rect === null) return;
      // The frame goes round the map's tiles. The overhang row above the first
      // tile row is the table's own color, so tall terrain in the first row
      // stands up out of the frame rather than a dark band sitting inside it.
      const { left, top } = rect;
      const right = rect.left + rect.width;
      const bottom = rect.top + rect.height;

      // The frame is the whole map's, wherever the camera has it, but the box
      // sits on the table at its opening size, so a zoomed map runs past it.
      // Each side past the box is cut at the box's edge, where the box fades
      // into the table; a side in the box keeps its frame.
      const cut = (overrun: number) => (overrun > EDGE_SLACK ? `${overrun}px` : OPEN_SIDE);
      const overruns = [-top, right - rect.box.width, bottom - rect.box.height, -left];
      // With every side cut, the clip is the box and the ring stands outside
      // it: none of it shows, wherever it is. A ring placed so already is left
      // where it is, as a zoomed map is panned in the box.
      const isAllCut = overruns.every((overrun) => overrun > EDGE_SLACK);
      if (isAllCut && cutRingRef.current === ring) return;
      cutRingRef.current = isAllCut ? ring : null;
      // The ring's line is a whole number of device pixels, or its outer edge
      // falls between two and blurs (2px at 1.25 is 2.5 device pixels). It is
      // never thinner than a picture of a board draws it.
      const ratio = window.devicePixelRatio || 1;
      const line = Math.ceil(BOARD_LINE_PX * ratio) / ratio;
      // Placed by its insets, not moved by a transform: layout lands the ring
      // on the pixels it always has, and a transform would draw it up to two
      // device pixels off them, against the map's edge.
      ring.style.insetInlineStart = `${left}px`;
      ring.style.insetBlockStart = `${top}px`;
      ring.style.inlineSize = `${rect.width}px`;
      ring.style.blockSize = `${rect.height}px`;
      ring.style.outlineWidth = `${line}px`;
      ring.style.clipPath = `inset(${overruns.map(cut).join(" ")})`;
    },
    [boxHeight, boxWidth, mapHeight, mapWidth, scale],
  );
  useBoardViewFollower(
    useCallback(
      (bv: BoardView | null) => {
        if (hasRect) place(bv);
      },
      [hasRect, place],
    ),
  );
  if (!hasRect) return null;
  return (
    <Stack
      as="span"
      aria-hidden="true"
      ref={ringRef}
      xstyle={[styles.ring, isAway && styles.frameAway]}
    />
  );
}

/**
 * How long the scale holds still before the frame comes back. The frame is
 * placed from the view the engine reports, which reaches the page a few
 * frames after the canvas draws it: in a zoom, and most of all into and out
 * of the whole map, a frame placed from it would stand round the map the
 * canvas has just left. It waits out the zoom instead.
 */
const RING_SETTLE_MS = 120;

/**
 * How long a frame put away for an ask waits for the view to move. A zoom
 * key at the closest scale moves nothing, and the frame comes back.
 */
const ASK_LAND_MS = 600;

/**
 * Whether the board's frame is put away, as it is placed from a view the
 * canvas may already have left, and with it any edge fade whose side
 * changed. They go when the viewer asks for a zoom, before the view it asks
 * for reaches the page, and come back once the view has moved and the scale
 * has held still: faded in, or at once under reduced motion. A wheel or a
 * pinch under reduced motion still moves the scale a notch at a time, and the
 * frame stays away until it is done rather than flickering between the
 * notches.
 */
function useFrameAway(): boolean {
  const scale = useBoardScale();
  const isZooming = useIsChanging(scale, RING_SETTLE_MS);
  // The view when the viewer asked, until the view leaves it. The view is
  // read when it changes rather than drawn again for each frame it moves.
  const [asked, setAsked] = useState<{ place: string | null } | null>(null);
  useEffect(
    () => onZoomAsked(() => setAsked({ place: viewPlace(useGameStore.getState().boardView) })),
    [],
  );
  useEffect(() => {
    if (asked === null) return;
    const hasMoved = (bv: BoardView | null) => viewPlace(bv) !== asked.place;
    if (hasMoved(useGameStore.getState().boardView)) {
      setAsked(null);
      return;
    }
    const unsubscribe = useGameStore.subscribe((state) => {
      if (hasMoved(state.boardView)) setAsked(null);
    });
    const timer = window.setTimeout(() => setAsked(null), ASK_LAND_MS);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [asked]);
  return asked !== null || isZooming;
}

/** Where the camera stands, as one value: its scale and its corner. */
function viewPlace(bv: BoardView | null): string | null {
  return bv === null ? null : `${bv.scale}/${bv.view.x}/${bv.view.y}`;
}

/**
 * How far apart two scales may be and still be one. A camera flight that
 * moves the view alone, as a board pulled past its edge springing back,
 * reports its scale through a logarithm and back, a hair off the one it
 * holds: that is no zoom, and the frame has no reason to go.
 */
const SAME_SCALE = 1e-4;

/**
 * Whether `value` changed by more than {@link SAME_SCALE} of itself in the
 * last `ms`. A first value is not a change.
 */
function useIsChanging(value: number | null, ms: number): boolean {
  const [settled, setSettled] = useState(value);
  const isSame =
    value !== null && settled !== null && Math.abs(value - settled) <= SAME_SCALE * settled;
  useEffect(() => {
    if (value === settled || isSame) return;
    if (value === null || settled === null) {
      setSettled(value);
      return;
    }
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [isSame, ms, settled, value]);
  return value !== null && settled !== null && !isSame;
}

/** How far a map edge may stray past the box and still be in it. */
const EDGE_SLACK = 0.5;
/** A side of the frame in the box: nothing of it is cut. */
const OPEN_SIDE = "-100vmax";

/** The width of the focus ring. */
const RING = spacingVars["--spacing-0-5"];

function BoardFades({
  box,
  map,
  scale,
}: {
  box: { width: number; height: number } | null;
  map: { width: number; height: number } | null;
  scale: number;
}) {
  // Which sides fade, held by value: the fades stand at the box's edges, so
  // only a side that comes to fade or stops draws them again.
  const more = useGameStore(
    useShallow((state) => {
      const rect = mapRect(state.boardView, box, map, scale);
      return rect === null ? null : fadedSides(rect.view, rect.map);
    }),
  );
  const isAway = useFrameAway();
  // The sides as they last faded with the frame in place, held while it is
  // away: those are what a side that has not changed keeps showing.
  const [steady, setSteady] = useState<Record<BoardSide, boolean> | null>(null);
  if (!isAway && more !== null && !sameSides(steady, more)) setSteady(more);
  if (more === null) return null;
  const looks = fadeLooks(more, steady, isAway);

  // Each side's fade stays in place, shown or not, so one coming or going
  // eases as the view nears an edge rather than blinking, and one that does
  // not change holds steady while the frame is away.
  return (["left", "right", "top", "bottom"] as const).map((side) => (
    <i
      aria-hidden="true"
      key={side}
      {...stylex.props(
        styles.fade,
        fadeSides[side],
        looks[side] === "hidden" && styles.fadeOff,
        looks[side] === "gone" && styles.frameAway,
      )}
    />
  ));
}

const FADE = matchLayout.boardFade;

const waitingPulse = stylex.keyframes({
  "0%": { opacity: 1 },
  "50%": { opacity: 0.35 },
  "100%": { opacity: 1 },
});

const styles = stylex.create({
  table: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateRows: "minmax(0, 1fr)",
    alignItems: "center",
    justifyItems: "center",
    minBlockSize: 0,
    minInlineSize: 0,
    overflow: "hidden",
    backgroundColor: awbrnVars.ink950,
    backgroundImage: {
      default: `radial-gradient(ellipse at 50% 45%, ${matchLayout.tableGlow}, transparent 70%)`,
      [pageLayout.phoneMedia]: "none",
    },
  },
  dock: {
    columnGap: spacingVars["--spacing-4"],
  },
  dockColumns: (boxWidth: number) => ({
    gridTemplateColumns: `minmax(0, 1fr) ${boxWidth}px minmax(0, 1fr)`,
  }),
  gather: (boxWidth: number, columnWidth: number) => ({
    gridTemplateColumns: `12px ${boxWidth}px minmax(0, 1fr) ${columnWidth}px 12px`,
    gridTemplateAreas: '". box . side ."',
  }),
  column: {
    alignSelf: "start",
    display: "flex",
    flexDirection: "column",
    gap: spacingVars["--spacing-4"],
    minInlineSize: 0,
    maxBlockSize: "100%",
    overflow: "hidden",
    zIndex: 3,
  },
  columnTop: (top: number) => ({
    paddingBlockStart: `${top}px`,
    paddingBlockEnd: spacingVars["--spacing-3"],
  }),
  columnLeft: {
    justifySelf: "stretch",
    alignItems: "flex-end",
    paddingInlineStart: spacingVars["--spacing-3"],
  },
  columnRight: {
    justifySelf: "stretch",
    alignItems: "flex-start",
    paddingInlineEnd: spacingVars["--spacing-3"],
  },
  columnGather: {
    gridArea: "side",
    justifySelf: "stretch",
    alignItems: "stretch",
  },
  boxWrap: {
    position: "relative",
    flexShrink: 0,
  },
  boxSize: (width: number, height: number) => ({
    inlineSize: `${width}px`,
    blockSize: `${height}px`,
  }),
  boxFill: {
    position: "absolute",
    inset: 0,
  },
  boxGather: {
    gridArea: "box",
  },
  boxDock: {
    gridColumn: "2",
  },
  box: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
    backgroundColor: awbrnVars.ink950,
  },
  canvasHost: {
    position: "absolute",
    inset: 0,
  },
  canvasHostWaiting: {
    opacity: 0,
  },
  nudge: (x: number, y: number) => ({
    transform: `translate(${x}px, ${y}px)`,
  }),
  // The ring stands on the map's edge, so the frame never covers a tile. It
  // casts no shadow: the tile cursor's corners reach past a last row's tiles,
  // and a shadow under the map's edge would gray them there.
  ring: {
    position: "absolute",
    pointerEvents: "none",
    zIndex: 1,
    transitionProperty: "opacity",
    transitionDuration: {
      default: "160ms",
      [pageLayout.reducedMotionMedia]: "0s",
    },
    outlineColor: awbrnVars.ink700,
    outlineOffset: 0,
    outlineStyle: "solid",
  },
  // The frame, and any fade whose side changed, put away while the view
  // they stand on may be stale (`useFrameAway`): out at once, so no frame
  // stands round a map the canvas has left, and back in over a moment (the
  // `ring` and `fade` transitions), so a zoom step dims the frame rather than
  // blinking it. A fade whose side did not change holds (`fadeLooks`).
  frameAway: {
    opacity: 0,
    transitionDuration: "0s",
  },
  // The board has the keyboard. The box may fill the table, which clips
  // anything outside it, so the ring is drawn just inside its edge, over the
  // map. It is two lines, light outside and dark in, so one of them stands
  // apart from any terrain under it: snow and roads take the light one in,
  // sea and forest the dark.
  focusRing: {
    position: "absolute",
    inset: 0,
    zIndex: 2,
    pointerEvents: "none",
    boxShadow: {
      default: "none",
      [stylex.when.siblingBefore(":has(canvas:focus-visible)", boardCanvasMarker)]:
        `inset 0 0 0 calc(2 * ${RING}) ${awbrnVars.ink900}`,
    },
    outlineColor: awbrnVars.blueOnInk,
    outlineOffset: `calc(-1 * ${RING})`,
    outlineStyle: {
      default: "none",
      [stylex.when.siblingBefore(":has(canvas:focus-visible)", boardCanvasMarker)]: "solid",
    },
    outlineWidth: RING,
  },
  // A phone says it in the tile row.
  notice: {
    position: "absolute",
    inset: 0,
    zIndex: 3,
    display: {
      default: "grid",
      [pageLayout.phoneMedia]: "none",
    },
    alignContent: "center",
    justifyContent: "center",
    gridTemplateColumns: `min(100%, ${matchLayout.railWidth})`,
    padding: spacingVars["--spacing-3"],
  },
  // A phone says it in the tile row: nothing is drawn over a tile.
  waiting: {
    position: "absolute",
    inset: 0,
    zIndex: 2,
    display: {
      default: "flex",
      [pageLayout.phoneMedia]: "none",
    },
    alignItems: "center",
    justifyContent: "center",
    gap: awbrnVars.spacing2_5,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.small,
    fontWeight: 600,
    pointerEvents: "none",
  },
  waitingLine: {
    display: "flex",
    alignItems: "center",
    gap: awbrnVars.spacing2_5,
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: matchLayout.target,
    paddingInline: spacingVars["--spacing-3"],
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.ink850,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.small,
    fontWeight: 600,
  },
  waitingDot: {
    inlineSize: matchLayout.dot,
    blockSize: matchLayout.dot,
    borderRadius: "50%",
    backgroundColor: awbrnVars.ink300,
    animationName: {
      default: waitingPulse,
      [pageLayout.reducedMotionMedia]: "none",
    },
    animationDuration: "1.2s",
    animationIterationCount: "infinite",
    animationTimingFunction: awbrnVars.easeStep,
  },
  fade: {
    position: "absolute",
    zIndex: 1,
    pointerEvents: "none",
    transitionProperty: "opacity",
    transitionDuration: {
      default: "160ms",
      [pageLayout.reducedMotionMedia]: "0s",
    },
  },
  fadeOff: {
    opacity: 0,
  },
});

const fadeSides = stylex.create({
  left: {
    insetBlock: 0,
    insetInlineStart: 0,
    inlineSize: matchLayout.fadeDepth,
    backgroundImage: `linear-gradient(90deg, ${FADE}, transparent)`,
  },
  right: {
    insetBlock: 0,
    insetInlineEnd: 0,
    inlineSize: matchLayout.fadeDepth,
    backgroundImage: `linear-gradient(-90deg, ${FADE}, transparent)`,
  },
  top: {
    insetInline: 0,
    insetBlockStart: 0,
    blockSize: matchLayout.fadeDepth,
    backgroundImage: `linear-gradient(180deg, ${FADE}, transparent)`,
  },
  bottom: {
    insetInline: 0,
    insetBlockEnd: 0,
    blockSize: matchLayout.fadeDepth,
    backgroundImage: `linear-gradient(0deg, ${FADE}, transparent)`,
  },
});
