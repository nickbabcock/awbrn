import { HStack, Stack } from "@astryxdesign/core/Stack";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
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
import { BoardAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";
import { MoveBudget, nextNudge, type Nudge } from "#/matches/components/device_grid_nudge.ts";
import { useHasBoardView } from "#/matches/components/BoardControls.tsx";
import type { TableLayout } from "#/matches/components/table_layout.ts";

/**
 * The ink table the board sits on, and the canvas box on it.
 *
 * The DOM sizes the box on the device pixel grid (`useTableLayout`), with room for the frame
 * the engine draws around the map; the engine centers the map in it.
 *
 * `overlay` holds what is drawn over the board (an order menu, a calculator
 * panel); it never takes a press from a tile.
 *
 * `waiting` names what the table is waiting on (the board, the archive) until
 * the engine reports its first view of the board. `isWaitingSaid` false shows
 * it without announcing it, for a wait the page already announces elsewhere.
 *
 * `notice` stands over the board's head at every size: something failed, or
 * must be known, and it carries the way out.
 */
export function BoardTable({
  canvasContainerRef,
  floating,
  layout,
  notice = null,
  overlay,
  tableRef,
  waiting = null,
  isWaitingSaid = true,
  xstyle,
  yourSeat,
}: {
  canvasContainerRef: RefObject<HTMLDivElement | null>;
  /** What stands over the whole table, such as a panel the player opened. */
  floating?: ReactNode;
  layout: TableLayout;
  notice?: ReactNode;
  overlay?: ReactNode;
  tableRef: RefObject<HTMLDivElement | null>;
  waiting?: string | null;
  isWaitingSaid?: boolean;
  /** Where the table sits, when it is not a match frame's own table. */
  xstyle?: stylex.StyleXStyles;
  /** The viewer's seat, whose units the board reads as "yours". */
  yourSeat?: number | null;
}) {
  const { box } = layout;
  const boxRef = useRef<HTMLDivElement>(null);
  const nudge = useDeviceGridNudge(boxRef);
  const hasBoardView = useHasBoardView();

  return (
    <Stack ref={tableRef} xstyle={[styles.table, xstyle]}>
      <Stack
        ref={boxRef}
        xstyle={[
          styles.boxWrap,
          box ? styles.boxSize(box.width, box.height) : styles.boxFill,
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
          {overlay}
        </Stack>
        <Stack as="span" aria-hidden="true" xstyle={styles.focusRing} />
      </Stack>
      {waiting !== null && !hasBoardView ? (
        <Waiting isSaid={isWaitingSaid} label={waiting} xstyle={styles.waiting} />
      ) : null}
      {floating}
      {notice === null ? null : <Stack xstyle={styles.notice}>{notice}</Stack>}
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

/** The width of the focus ring. */
const RING = spacingVars["--spacing-0-5"];

const waitingPulse = stylex.keyframes({
  "0%": { opacity: 1 },
  "50%": { opacity: 0.35 },
  "100%": { opacity: 1 },
});

const styles = stylex.create({
  // While a resize waits for the engine's next frame, the last frame keeps
  // its shape, cropped about the middle, rather than being squashed to the
  // new box. (`none` would draw it a device pixel per CSS pixel.)
  canvas: {
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "cover",
    objectPosition: "center",
    imageRendering: "pixelated",
    outline: "none",
    touchAction: "none",
  },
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
    outlineColor: awbrnVars.mark,
    outlineOffset: `calc(-1 * ${RING})`,
    outlineStyle: {
      default: "none",
      [stylex.when.siblingBefore(":has(canvas:focus-visible)", boardCanvasMarker)]: "solid",
    },
    outlineWidth: RING,
  },
  notice: {
    position: "absolute",
    insetBlockStart: {
      default: spacingVars["--spacing-3"],
      [pageLayout.uprightPhoneMedia]: "66px",
    },
    zIndex: 4,
    justifySelf: "center",
    inlineSize: `min(26rem, calc(100% - 2 * ${awbrnVars.spacing2_5}))`,
    boxShadow: `0 0 0 2px ${awbrnVars.mark}`,
  },
  waiting: {
    position: "absolute",
    inset: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: awbrnVars.spacing2_5,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.small,
    fontWeight: 600,
    pointerEvents: "none",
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
});

/** The class of a canvas that stands on a {@link BoardTable}. */
export const boardCanvasClass = stylex.props(styles.canvas).className ?? "";
