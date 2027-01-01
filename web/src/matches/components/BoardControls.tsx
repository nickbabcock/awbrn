import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { matchLayout } from "#/matches/components/matchLayout.ts";
import { Button } from "#/ui/Button.tsx";
import { IconKeyboard, IconMinus, IconPlus, IconWholeMap } from "#/ui/icons.tsx";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import { canZoomWay } from "#/matches/components/zoom_limits.ts";
import type { BoardView } from "#/wasm/awbrn_wasm.js";
import {
  cssUnitStep,
  deviceGrid,
  fillTableLayout,
  tableLayout,
  type DeviceGrid,
  type TableLayout,
  type TableMeasure,
} from "#/matches/components/table_layout.ts";
import { OPENING_SCALE } from "#/matches/components/tile_anchor.ts";
import { opensView, type OpenedBoard } from "#/matches/components/opening_view.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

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

/** True once the engine has reported its first view of the board. */
export function useHasBoardView(): boolean {
  return useGameStore((state) => state.boardView !== null);
}

/** Less than a row or a column of the map is out of view, all edges together. */
function viewHoldsMap({ map, view }: BoardView): boolean {
  const hidden = (from: number, length: number, size: number) =>
    Math.max(from, 0) + Math.max(size - from - length, 0);
  return hidden(view.x, view.width, map.width) < 1 && hidden(view.y, view.height, map.height) < 1;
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
    <span aria-label="Board view" role="group" className={css(styles.keys)}>
      <span className={css({ display: "flex" }, styles.frame, styles.zoomGroup)}>
        <Button
          icon={<IconMinus />}
          isDisabled={!canZoomOut}
          isIconOnly
          label="Zoom out"
          onClick={() => zoom(-1)}
          tooltip="Zoom out (-)"
          variant="ghost"
          css={styles.key}
        />
        <span aria-hidden="true" className={css(styles.readout)}>
          {formatScale(scale)}
        </span>
        <Button
          icon={<IconPlus />}
          isDisabled={!canZoomIn}
          isIconOnly
          label="Zoom in"
          onClick={() => zoom(1)}
          tooltip="Zoom in (=)"
          variant="ghost"
          css={styles.key}
        />
      </span>
      {whole.isAvailable ? (
        <Button
          aria-pressed={whole.isWhole}
          icon={<IconWholeMap />}
          isIconOnly
          label={whole.isWhole ? "Back to the outlined view" : "Whole map"}
          onClick={() => whole.toggle()}
          tooltip={whole.isWhole ? "Back to the outlined view" : "Whole map"}
          variant="ghost"
          css={css.raw(styles.key, styles.frame, whole.isWhole && styles.wholeOn)}
        />
      ) : null}
      <Button
        aria-haspopup="dialog"
        icon={<IconKeyboard />}
        isIconOnly
        aria-keyshortcuts="?"
        label="Keys"
        onClick={openKeysHelp}
        tooltip="Keys (?)"
        variant="ghost"
        css={css.raw(styles.key, styles.frame)}
      />
    </span>
  );
}

/**
 * The whole map, and back, as one key: an icon, or with its words where there
 * is room. There is none while the whole map is in view already.
 */
export function WholeMapKey({
  isWide = false,
  runner,
  css: cssProp,
}: {
  isWide?: boolean;
  runner: GameRunner;
  css?: SystemStyleObject;
}) {
  const whole = useWholeMap(runner);
  if (!whole.isAvailable) return null;
  return (
    <Button
      aria-pressed={whole.isWhole}
      icon={<IconWholeMap />}
      isIconOnly={!isWide}
      label={whole.isWhole ? "Back to the outlined view" : "Whole map"}
      onClick={() => whole.toggle()}
      variant="secondary"
      css={css.raw(
        quietKey.outline,
        isWide ? styles.wideKey : matchKeyStyles.square,
        cssProp,
        whole.isWhole && matchKeyStyles.pressed,
      )}
    >
      {isWide ? "Whole map" : undefined}
    </Button>
  );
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
 * on: the player's army in a match, else the middle of the table, and again as
 * the table grows or shrinks under a scale the viewer left alone (`opensView`).
 * A phone keeps the engine's own opening and its touch floor. True once this
 * board stands at its opening view.
 */
export function useOpeningView(runner: GameRunner, layout: TableLayout, board: unknown): boolean {
  const hasView = useGameStore((state) => state.boardView !== null);
  const scale = layout.mode === "box" ? layout.scale : null;
  const isFill = layout.mode === "fill";

  const opened = useRef<OpenedBoard | null>(null);
  const [shown, setShown] = useState<unknown>(null);
  useEffect(() => {
    if (!hasView) {
      opened.current = null;
      setShown(null);
      return;
    }
    // A phone's board opens itself.
    if (isFill) setShown(board);
    const view = useGameStore.getState().boardView;
    const current = view === null || view.wholeMap ? null : view.scale;
    if (scale === null || !opensView(opened.current, board, scale, current)) return;
    opened.current = { board, scale };
    void runner
      .openView(scale)
      .catch((error: unknown) => {
        console.error("Error opening the board view:", error);
      })
      .finally(() => setShown(board));
  }, [board, hasView, isFill, runner, scale]);
  return hasView && shown === board;
}

const styles = {
  // A column beside the board can be narrower than the keys' one line: they
  // wrap inside it rather than running under the rail.
  keys: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    flexShrink: "0",
    gap: "1.5",
  }),
  frame: css.raw({
    backgroundColor: { base: "ink.900", _hover: "ink.900", _active: "ink.900" },
    boxShadow: {
      base: "inset 0 0 0 1px {colors.ink.700}",
      _active: "inset 0 0 0 1px {colors.ink.700}",
    },
  }),
  zoomGroup: css.raw({ display: "inline-flex", alignItems: "center" }),
  key: css.raw({
    inlineSize: matchLayout.target,
    blockSize: { base: matchLayout.target, _coarse: matchLayout.target },
    minInlineSize: matchLayout.target,
    paddingInline: "0",
    color: "text",
  }),
  readout: css.raw({
    textStyle: "figure",
    display: "inline-grid",
    placeItems: "center",
    minInlineSize: matchLayout.scaleReadout,
    paddingInline: "1",
    blockSize: matchLayout.target,
    borderInlineColor: "{colors.ink.700}",
    borderInlineStyle: "solid",
    borderInlineWidth: "1px",
    color: "text",
    fontSize: "12.5",
    fontWeight: "600",
    letterSpacing: "-0.02em",
  }),
  wholeOn: css.raw({
    backgroundColor: { base: "ink.100", _hover: "ink.100", _active: "ink.100" },
    color: "ink.950",
  }),
  wideKey: css.raw({ flexGrow: "1", minInlineSize: "0", paddingInline: "1" }),
};
