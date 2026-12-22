import { HStack, Stack } from "@astryxdesign/core/Stack";
import { radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useShallow } from "zustand/react/shallow";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import {
  boardCanvasMarker,
  matchLayout,
  matchType,
} from "#/matches/components/matchLayout.stylex.ts";
import { BoardMoment } from "#/matches/components/BoardMoment.tsx";
import { BoardAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";
import { MoveBudget, nextNudge, type Nudge } from "#/matches/components/device_grid_nudge.ts";
import {
  fadedSides,
  fadeLooks,
  sameSides,
  type BoardSide,
} from "#/matches/components/board_fades.ts";
import { TILE_PX, useHasBoardView, type TableLayout } from "#/matches/components/BoardControls.tsx";
import { useGameStore } from "#/engine/store.ts";
import { isZooming } from "#/matches/components/board_motion.ts";
import type { BoardView } from "#/wasm/awbrn_wasm.js";

/**
 * The ink table the board sits on, and the canvas box on it.
 *
 * The DOM sizes the box (`useTableLayout`): `min(table, map at the opening
 * scale)` per axis, in whole device pixels and on the device pixel grid.
 * The engine fills the box and centers the map in it, and draws the board's
 * frame around the map, under its sprites; the box leaves room for the frame
 * on every side (`tableLayout`). On each side where more map lies past the
 * box, the box fades into the table. While the board has the keyboard, the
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
  // A phone opens where the engine puts it, so no side fades before the
  // engine reports its view.
  const fadedMap = mode === "phone" ? null : map;
  const hasBoardView = useHasBoardView();
  const hasColumns = mode === "dock" || mode === "gather";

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
          <BoardFades box={box} map={fadedMap} scale={layout.scale} />
          <BoardMoment nameOf={nameOf} />
          {overlay}
        </Stack>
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

  // After every render, and it ends: a null nudge or a spent budget sets nothing.
  // eslint-disable-next-line react-hooks/exhaustive-deps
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
 * What the box shows of the map, and the map, in tiles.
 *
 * Before the engine reports its view, the map is where it opens: centered in
 * the box with its overhang row, the frame's room around both.
 */
function mapRect(
  bv: BoardView | null,
  box: { width: number; height: number } | null,
  map: { width: number; height: number } | null,
  scale: number,
) {
  if (bv !== null) return { view: bv.view, map: bv.map };
  if (box === null || map === null) return null;
  const tile = TILE_PX * scale;
  const left = (box.width - map.width * tile) / 2;
  const top = (box.height - (map.height + 1) * tile) / 2 + tile;
  return {
    view: { x: -left / tile, y: -top / tile, width: box.width / tile, height: box.height / tile },
    map,
  };
}

/**
 * Whether an edge fade whose side changed is put away. Which sides fade is
 * read from the view the engine reports, which reaches the page a few frames
 * after the canvas draws it: in a zoom, and most of all into and out of the
 * whole map, a side read from it would fade a board the canvas has just
 * left. It goes while the engine says the camera zooms, and comes back once
 * it rests: faded in, or at once under reduced motion. A wheel or a pinch is
 * one zoom until it settles, so it stays away until that is done rather than
 * flickering between the notches.
 */
function useFadesAway(): boolean {
  return useGameStore((state) => isZooming(state.boardView));
}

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
  const isAway = useFadesAway();
  // The sides as they last faded at rest, held while the fades are away:
  // those are what a side that has not changed keeps showing.
  const [steady, setSteady] = useState<Record<BoardSide, boolean> | null>(null);
  if (!isAway && more !== null && !sameSides(steady, more)) setSteady(more);
  if (more === null) return null;
  const looks = fadeLooks(more, steady, isAway);

  // Each side's fade stays in place, shown or not, so one coming or going
  // eases as the view nears an edge rather than blinking, and one that does
  // not change holds steady while the fades are away.
  return (["left", "right", "top", "bottom"] as const).map((side) => (
    <i
      aria-hidden="true"
      key={side}
      {...stylex.props(
        styles.fade,
        fadeSides[side],
        looks[side] === "hidden" && styles.fadeOff,
        looks[side] === "gone" && styles.fadeAway,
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
  // A fade whose side changed, put away while the view it stands on may be
  // stale (`useFadesAway`): out at once, so no fade dims a board the canvas
  // has left, and back in over a moment (the `fade` transition), so a zoom
  // step dims it rather than blinking it. A fade whose side did not change
  // holds (`fadeLooks`).
  fadeAway: {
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
