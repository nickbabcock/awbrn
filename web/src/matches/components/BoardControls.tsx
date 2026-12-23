import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconKeyboard, IconMinus, IconPlus, IconWholeMap } from "#/ui/icons.tsx";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import { canZoomWay } from "#/matches/components/zoom_limits.ts";
import type { BoardView, TileRect } from "#/wasm/awbrn_wasm.js";
import {
  cssUnitStep,
  deviceGrid,
  fillTableLayout,
  tableLayout,
  type DeviceGrid,
  type TableLayout,
  type TableMeasure,
} from "#/matches/components/table_layout.ts";
import { OPENING_SCALE, TILE_PX } from "#/matches/components/tile_anchor.ts";
import { opensView, type OpenedBoard } from "#/matches/components/opening_view.ts";

export { OPENING_SCALE, TILE_PX };

/**
 * Call `place` with the engine's view now and each time it changes, without
 * drawing the page again: the view changes on every frame of a drag or a
 * zoom, and what follows it (the board's frame, the locator's view) is
 * written straight onto the page in the frame the view changed in. `place`
 * runs again whenever it changes, so it may close over props.
 */
export function useBoardViewFollower(place: (view: BoardView | null) => void): void {
  useLayoutEffect(() => {
    place(useGameStore.getState().boardView);
    return useGameStore.subscribe((state, previous) => {
      if (state.boardView !== previous.boardView) place(state.boardView);
    });
  }, [place]);
}

/** The scale the board shows, or null before the engine reports a view. */
export function useBoardScale(): number | null {
  return useGameStore((state) => state.boardView?.scale ?? null);
}

/**
 * The board's map size in tiles, or null before the engine reports a view.
 * A page that reads only this is not drawn again for every camera frame.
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

/** True once the engine has reported its first view of the board. */
export function useHasBoardView(): boolean {
  return useGameStore((state) => state.boardView !== null);
}

function viewHoldsMap(bv: BoardView): boolean {
  const { map, view } = bv;
  // The overhang row above the first tile row is not map; a pixel of the art
  // of slack keeps a snapped camera from reading as cropped.
  const slack = 1 / 16;
  return (
    view.x <= slack &&
    view.y <= slack &&
    view.x + view.width >= map.width - slack &&
    view.y + view.height >= map.height - slack
  );
}

/**
 * Whole map, and back. The engine keeps whether the whole map is open
 * (`BoardView.wholeMap`), and the view it left, which it outlines on the
 * board and which `restoreView` goes back to. It closes the whole map however
 * the camera leaves it: Back, a zoom key, a wheel, a pinch or a tap that
 * jumps. The key reads as pressed from the press, until the engine has taken
 * it and said whether the whole map is open.
 */
export function useWholeMap(runner: GameRunner) {
  // A press not yet taken is kept with the board, shared by the desktop keys
  // and the phone view key, so the two never disagree about which way the
  // toggle goes; it goes when another match's board is claimed.
  const asked = useGameStore((state) => state.wholeMapAsked);
  const setAsked = useGameStore((state) => state.actions.setWholeMapAsked);
  const ask = useGameStore((state) => state.actions.askWholeMap);
  // Only what the keys read, each held by value: the page that holds these
  // keys does not draw again on every frame the camera moves.
  const hasView = useGameStore((state) => state.boardView !== null);
  const wholeMap = useGameStore((state) => state.boardView?.wholeMap ?? false);
  const mapFits = useGameStore((state) =>
    state.boardView === null ? false : viewHoldsMap(state.boardView),
  );
  const canZoomOut = useGameStore((state) => canZoomWay(state.boardView, -1));

  const isWhole = asked || wholeMap;
  const open = useCallback(() => {
    if (useGameStore.getState().boardView === null) return;
    // A press that settles after Back and another press leaves that one
    // waiting: the key goes on reading as pressed until its own fit is in.
    const letGo = ask();
    void runner
      .fitBoard()
      .catch((error: unknown) => {
        console.error("Error showing the whole map:", error);
      })
      .finally(letGo);
  }, [runner, ask]);
  const back = useCallback(() => {
    setAsked(false);
    void runner.restoreView().catch((error: unknown) => {
      console.error("Error returning from the whole map:", error);
    });
  }, [runner, setAsked]);

  return {
    back,
    isWhole,
    /**
     * Nothing to open while the whole map is already in view, or while the
     * board is at the whole map's scale, which may leave out a strip at the
     * edges to show the map larger.
     */
    isAvailable: isWhole || (hasView && !mapFits && canZoomOut),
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
  // Only what the keys show, each held by value: the keys do not draw again
  // on every frame the camera moves.
  const scale = useBoardScale() ?? OPENING_SCALE;
  const canZoomIn = useGameStore((state) => canZoomWay(state.boardView, 1));
  const canZoomOut = useGameStore((state) => canZoomWay(state.boardView, -1));
  const whole = useWholeMap(runner);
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
          isDisabled={!canZoomOut}
          isIconOnly
          label="Zoom out"
          onClick={() => zoom(-1)}
          tooltip="Zoom out (-)"
          variant="ghost"
          xstyle={styles.key}
        />
        <HStack as="span" aria-hidden="true" xstyle={[figureStyles.figure, styles.readout]}>
          {formatScale(scale)}
        </HStack>
        <Button
          icon={<Icon icon={IconPlus} />}
          isDisabled={!canZoomIn}
          isIconOnly
          label="Zoom in"
          onClick={() => zoom(1)}
          tooltip="Zoom in (=)"
          variant="ghost"
          xstyle={styles.key}
        />
      </HStack>
      <Button
        aria-pressed={whole.isWhole}
        icon={<Icon icon={IconWholeMap} />}
        isDisabled={!whole.isAvailable}
        isIconOnly
        label={whole.isWhole ? "Back to the outlined view" : "Whole map"}
        onClick={() => whole.toggle()}
        tooltip={
          whole.isAvailable
            ? whole.isWhole
              ? "Back to the outlined view"
              : "Whole map"
            : "Zoomed out as far as the map goes"
        }
        variant="ghost"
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
        variant="ghost"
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
  const map = useBoardMap();
  const mapFits = useMapFits();
  const pictureRef = useRef<HTMLButtonElement>(null);
  const viewRef = useRef<HTMLElement>(null);
  const dragRef = useRef(false);
  // The view's box and the columns and rows it shows follow the camera, so
  // they are written straight onto the picture rather than drawn again.
  const placeView = useCallback((bv: BoardView | null) => {
    const picture = pictureRef.current;
    const box = viewRef.current;
    if (bv === null || picture === null || box === null) return;
    const { width, height } = bv.map;
    const rect = clampRect(bv.view, width, height);
    box.style.insetInlineStart = `${(rect.x / width) * 100}%`;
    box.style.insetBlockStart = `${(rect.y / height) * 100}%`;
    box.style.inlineSize = `${(rect.width / width) * 100}%`;
    box.style.blockSize = `${(rect.height / height) * 100}%`;
    const first = { x: Math.floor(rect.x) + 1, y: Math.floor(rect.y) + 1 };
    const last = {
      x: Math.min(Math.ceil(rect.x + rect.width), width),
      y: Math.min(Math.ceil(rect.y + rect.height), height),
    };
    const description = `Showing columns ${first.x} to ${last.x}, rows ${first.y} to ${last.y}. Arrow keys move the view.`;
    if (picture.getAttribute("aria-description") !== description) {
      picture.setAttribute("aria-description", description);
    }
  }, []);
  // Placed again once the picture is shown, as the map comes to be cropped.
  const isShown = map !== null && !mapFits;
  useBoardViewFollower(
    useCallback(
      (bv: BoardView | null) => {
        if (isShown) placeView(bv);
      },
      [isShown, placeView],
    ),
  );
  if (map === null || mapFits) return null;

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
    const bv = useGameStore.getState().boardView;
    if (step === undefined || bv === null) return;
    event.preventDefault();
    const rect = clampRect(bv.view, map.width, map.height);
    const share = event.shiftKey ? 1 : 0.25;
    const dx = Math.max(Math.round(bv.view.width * share), 1) * step.x;
    const dy = Math.max(Math.round(bv.view.height * share), 1) * step.y;
    centerOn(rect.x + rect.width / 2 + dx, rect.y + rect.height / 2 + dy, true);
  };

  return (
    <figure {...stylex.props(styles.frame, styles.locator)}>
      <button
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
        <Stack as="span" aria-hidden="true" ref={viewRef} xstyle={styles.locatorView} />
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

/** The whole map, and back, as one key: an icon, or with its words where there is room. */
export function WholeMapKey({
  isWide = false,
  runner,
  xstyle,
}: {
  isWide?: boolean;
  runner: GameRunner;
  xstyle?: stylex.StyleXStyles;
}) {
  const whole = useWholeMap(runner);
  return (
    <Button
      aria-pressed={whole.isWhole}
      icon={<Icon icon={IconWholeMap} />}
      isDisabled={!whole.isAvailable}
      isIconOnly={!isWide}
      label={whole.isWhole ? "Back to the outlined view" : "Whole map"}
      onClick={() => whole.toggle()}
      variant="secondary"
      xstyle={[
        matchKeyStyles.outline,
        isWide ? styles.wideKey : matchKeyStyles.square,
        xstyle,
        whole.isWhole && matchKeyStyles.pressed,
      ]}
    >
      {isWide ? (
        <>
          <span {...stylex.props(styles.wideWord)}>Whole map</span>
          <span {...stylex.props(styles.narrowWord)}>Map</span>
        </>
      ) : undefined}
    </Button>
  );
}

const FIRST_TOUCH_KEY = "awbrn.board.firstTouchSeen";

/**
 * Once per device, a touch screen says over the board how the board moves: "Drag
 * to pan · pinch to zoom" with OK. Until then it holds `children` back. A
 * phone is told from the start. A laptop with a touch screen as well as a
 * mouse is told once a finger first presses the page, and a mouse alone is
 * never told about fingers. A finger's first pan or pinch on the board shows
 * the hint is not needed, so it goes then, or is never shown. It is a hint
 * and not news, so it is not a live region: a screen reader finds it where it
 * stands.
 */
export function FirstTouchHint({ children }: { children: ReactNode }) {
  const isTouchFirst = useMediaQuery("(pointer: coarse)");
  const canTouch = useMediaQuery("(any-pointer: coarse)");
  const [hasTouched, setHasTouched] = useState(false);
  const [isSeen, setIsSeen] = useState(true);
  useEffect(() => {
    try {
      setIsSeen(window.localStorage.getItem(FIRST_TOUCH_KEY) !== null);
    } catch {
      setIsSeen(true);
    }
  }, []);
  const isWatching = !isSeen && (isTouchFirst || canTouch);
  const isShowing = !isSeen && (isTouchFirst || (canTouch && hasTouched));
  const dismiss = useCallback(() => {
    setIsSeen(true);
    try {
      window.localStorage.setItem(FIRST_TOUCH_KEY, "1");
    } catch {
      // A browser that keeps nothing shows the hint again next time.
    }
  }, []);

  // A finger on the page shows a screen can be touched; one that moves on
  // the board is a pan or a pinch.
  useEffect(() => {
    if (!isWatching) return;
    const starts = new Map<number, { x: number; y: number }>();
    const onDown = (event: globalThis.PointerEvent) => {
      if (event.pointerType !== "touch") return;
      setHasTouched(true);
      if (isBoardCanvas(event.target))
        starts.set(event.pointerId, { x: event.clientX, y: event.clientY });
    };
    const onMove = (event: globalThis.PointerEvent) => {
      const start = starts.get(event.pointerId);
      if (!start) return;
      if (
        starts.size > 1 ||
        Math.hypot(event.clientX - start.x, event.clientY - start.y) >= PAN_SLOP_PX
      ) {
        dismiss();
      }
    };
    const onUp = (event: globalThis.PointerEvent) => starts.delete(event.pointerId);
    window.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("pointermove", onMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onUp, { capture: true });
    window.addEventListener("pointercancel", onUp, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("pointermove", onMove, { capture: true });
      window.removeEventListener("pointerup", onUp, { capture: true });
      window.removeEventListener("pointercancel", onUp, { capture: true });
    };
  }, [dismiss, isWatching]);

  if (!isShowing) return <>{children}</>;
  return (
    <HStack as="span" xstyle={styles.hint}>
      <HStack as="span" xstyle={styles.hintText}>
        Drag to pan · pinch to zoom
      </HStack>
      <Button
        label="OK"
        onClick={dismiss}
        variant="secondary"
        xstyle={[matchKeyStyles.floating, styles.hintKey]}
      />
    </HStack>
  );
}

/** How far a finger moves on the board before it is a pan rather than a tap. */
const PAN_SLOP_PX = 10;

/** Whether this is a board's canvas. */
function isBoardCanvas(target: EventTarget | null): boolean {
  return target instanceof HTMLCanvasElement && target.getAttribute("role") === "application";
}

export type { TableLayout, TableMode } from "#/matches/components/table_layout.ts";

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
 * The canvas box and opening scale of the table `ref` measures, read at load
 * and on resize, never on zoom. `fills` gives the board the whole table, as a
 * phone does. `beside` and `beneath` are the room kept clear of the board,
 * when `ref` is the match frame with its armies rather than the table alone.
 */
export function useTableLayout(
  ref: RefObject<HTMLElement | null>,
  map: { width: number; height: number } | null,
  { beneath = 0, beside = 0, fills }: { beneath?: number; beside?: number; fills: boolean },
): TableLayout {
  const [measure, setMeasure] = useState<(TableMeasure & { grid: DeviceGrid }) | null>(null);

  useEffect(() => {
    const table = ref.current;
    if (!table) return;
    const read = () => {
      const bounds = table.getBoundingClientRect();
      const next = {
        width: bounds.width - beside,
        height: bounds.height - beneath,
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
  }, [beneath, beside, ref]);

  if (measure !== null && fills) return fillTableLayout(measure, measure.grid);
  if (measure === null || map === null) {
    return { mode: fills ? "fill" : "pending", scale: OPENING_SCALE, box: null };
  }
  return tableLayout(measure, map, measure.grid);
}

/**
 * Open each desktop board at the layout's scale, on what the engine opens it
 * on: the player's army in a match, else the middle of the table, once (see
 * `opensView`). A phone keeps the engine's own opening and its touch floor.
 */
export function useOpeningView(runner: GameRunner, layout: TableLayout, board: unknown): void {
  const hasView = useGameStore((state) => state.boardView !== null);
  const scale = layout.mode === "box" ? layout.scale : null;

  const opened = useRef<OpenedBoard | null>(null);
  useEffect(() => {
    if (!hasView) {
      opened.current = null;
      return;
    }
    if (scale === null || !opensView(opened.current, board)) return;
    opened.current = { board };
    void runner.openView(scale).catch((error: unknown) => {
      console.error("Error opening the board view:", error);
    });
  }, [board, hasView, runner, scale]);
}

const styles = stylex.create({
  // A column beside the board can be narrower than the keys' one line: they
  // wrap inside it rather than running under the rail.
  keys: {
    display: "flex",
    flexWrap: "wrap",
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
    outlineColor: awbrnVars.mark,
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
  hint: {
    pointerEvents: "auto",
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
  // Beside the review keys on a narrow side, the first word is what goes.
  wideWord: {
    display: { default: null, "@container flank (width < 200px)": "none" },
  },
  narrowWord: {
    display: { default: "none", "@container flank (width < 200px)": "inline" },
  },
  wideKey: {
    flexGrow: 1,
    minInlineSize: 0,
    paddingInline: "4px",
  },
});
