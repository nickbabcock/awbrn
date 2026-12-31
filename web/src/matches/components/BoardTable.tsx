import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { matchLayout } from "#/matches/components/matchLayout.ts";
import { BoardAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";
import { MoveBudget, nextNudge, type Nudge } from "#/matches/components/device_grid_nudge.ts";
import type { TableLayout } from "#/matches/components/table_layout.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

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
  isOpened,
  layout,
  notice = null,
  overlay,
  tableRef,
  waiting = null,
  isWaitingSaid = true,
  css: cssProp,
  yourSeat,
}: {
  canvasContainerRef: RefObject<HTMLDivElement | null>;
  /** What stands over the whole table, such as a panel the player opened. */
  floating?: ReactNode;
  /** The board stands at its opening view (`useOpeningView`), so it can be shown. */
  isOpened: boolean;
  layout: TableLayout;
  notice?: ReactNode;
  overlay?: ReactNode;
  tableRef: RefObject<HTMLDivElement | null>;
  waiting?: string | null;
  isWaitingSaid?: boolean;
  /** Where the table sits, when it is not a match frame's own table. */
  css?: SystemStyleObject;
  /** The viewer's seat, whose units the board reads as "yours". */
  yourSeat?: number | null;
}) {
  const { box } = layout;
  const boxRef = useRef<HTMLDivElement>(null);
  const nudge = useDeviceGridNudge(boxRef);

  return (
    <div ref={tableRef} className={css(styles.table, cssProp)}>
      <div
        ref={boxRef}
        className={css(styles.boxWrap, !box && styles.boxFill)}
        style={{
          inlineSize: box?.width,
          blockSize: box?.height,
          transform:
            nudge.x !== 0 || nudge.y !== 0 ? `translate(${nudge.x}px, ${nudge.y}px)` : undefined,
        }}
      >
        <div
          className={css({ display: "flex", flexDirection: "column" }, styles.box)}
          data-board-canvas=""
        >
          {/* Until the engine reports its view, the canvas may show a frame
              drawn before the board is (black), or a view it does not open at; the table's ink shows
              instead. Transparent rather than hidden, so it keeps the keys. */}
          <div
            aria-busy={isOpened ? undefined : true}
            ref={canvasContainerRef}
            className={css(styles.canvasHost, !isOpened && styles.canvasHostWaiting)}
          />
          {isOpened ? overlay : null}
        </div>
        <span aria-hidden="true" className={css(styles.focusRing)} />
      </div>
      {waiting !== null && !isOpened ? (
        <Waiting isSaid={isWaitingSaid} label={waiting} css={styles.waiting} />
      ) : null}
      {floating}
      {notice === null ? null : <div className={css(styles.notice)}>{notice}</div>}
      <BoardAnnouncer yourSeat={yourSeat} />
    </div>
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
  css: cssProp,
}: {
  isSaid?: boolean;
  label: string;
  css: SystemStyleObject;
}) {
  return (
    <span role={isSaid ? "status" : undefined} className={css({ display: "flex" }, cssProp)}>
      <span aria-hidden="true" className={css(styles.waitingDot)} />
      {label}
    </span>
  );
}

const styles = {
  // While a resize waits for the engine's next frame, the last frame keeps
  // its shape, cropped about the middle, rather than being squashed to the
  // new box. (`none` would draw it a device pixel per CSS pixel.)
  canvas: css.raw({
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "cover",
    objectPosition: "center",
    imageRendering: "pixelated",
    outline: "none",
    touchAction: "none",
  }),
  table: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateRows: "minmax(0, 1fr)",
    alignItems: "center",
    justifyItems: "center",
    minBlockSize: "0",
    minInlineSize: "0",
    overflow: "hidden",
    backgroundColor: "ink.950",
  }),
  boxWrap: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    flexShrink: "0",
  }),

  boxFill: css.raw({ position: "absolute", inset: "0" }),
  box: css.raw({
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    backgroundColor: "ink.950",
  }),
  canvasHost: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inset: "0",
  }),
  canvasHostWaiting: css.raw({ opacity: "0" }),

  // The board has the keyboard. The box may fill the table, which clips
  // anything outside it, so the ring is drawn just inside its edge, over the
  // map. It is two lines, light outside and dark in, so one of them stands
  // apart from any terrain under it: snow and roads take the light one in,
  // sea and forest the dark.
  focusRing: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inset: "0",
    zIndex: "2",
    pointerEvents: "none",
    boxShadow: {
      base: "none",
      _boardFocus: "inset 0 0 0 calc(2 * {spacing.0.5}) {colors.ink.900}",
    },
    outlineColor: "mark",
    outlineOffset: "calc(-1 * {spacing.0.5})",
    outlineStyle: { base: "none", _boardFocus: "solid" },
    outlineWidth: "{spacing.0.5}",
  }),
  notice: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlockStart: { base: "{spacing.3}", _upright: "66px" },
    zIndex: "4",
    justifySelf: "center",
    inlineSize: "min(26rem, calc(100% - 2 * {spacing.2.5}))",
    boxShadow: "0 0 0 2px {colors.mark}",
  }),
  waiting: css.raw({
    position: "absolute",
    inset: "0",
    zIndex: "2",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2.5",
    color: "text.secondary",
    fontSize: "14",
    fontWeight: "600",
    pointerEvents: "none",
  }),
  waitingDot: css.raw({
    display: "flex",
    flexDirection: "column",
    inlineSize: matchLayout.dot,
    blockSize: matchLayout.dot,
    borderRadius: "50%",
    backgroundColor: "ink.300",
    animationName: { base: "waiting", _reducedMotion: "none" },
    animationDuration: "1.2s",
    animationIterationCount: "infinite",
    animationTimingFunction: "step",
  }),
};

/** The class of a canvas that stands on a {@link BoardTable}. */
export const boardCanvasClass = css(styles.canvas) ?? "";
