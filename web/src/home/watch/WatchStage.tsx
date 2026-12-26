/*
 * A recorded match, played on the game's own board for somebody to watch. A picture of the board as
 * it begins stands first, and comes back for a moment as the match begins again.
 */

import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import start from "./start.png?url";

const WatchBoard = lazy(() => import("./WatchBoard.tsx"));

/** Leaves the picture and the page standing where the board cannot be opened. */
class BoardBoundary extends Component<
  { children: ReactNode; onFail: () => void },
  { hasFailed: boolean }
> {
  override state = { hasFailed: false };

  static getDerivedStateFromError() {
    return { hasFailed: true };
  }

  override componentDidCatch() {
    this.props.onFail();
  }

  override render() {
    return this.state.hasFailed ? null : this.props.children;
  }
}

type Load = "waiting" | "asks" | "loading" | "failed" | "open";

export function WatchStage() {
  const region = useRef<HTMLDivElement>(null);
  const [load, setLoad] = useState<Load>("waiting");
  const [isPaused, setIsPaused] = useState(false);
  const [isCovered, setIsCovered] = useState(true);
  useDeviceStep(region);

  useEffect(() => {
    if (load !== "waiting") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) setIsPaused(true);
    // The visitor who asked for less data loads the board with a tap.
    if (asksForLessData()) {
      setLoad("asks");
      return;
    }
    return whenIdle(() => setLoad("loading"));
  }, [load]);

  return (
    <Stack xstyle={styles.stage}>
      <Stack ref={region} xstyle={styles.region}>
        <Stack xstyle={styles.board}>
          {load === "loading" || load === "open" ? (
            <BoardBoundary onFail={() => setLoad("failed")}>
              <Suspense>
                <WatchBoard
                  isPaused={isPaused}
                  onCover={setIsCovered}
                  onFail={() => setLoad("failed")}
                  onOpen={() => setLoad("open")}
                />
              </Suspense>
            </BoardBoundary>
          ) : null}
          <img
            alt="A battle in Advance Wars. The blue and the gray army fight across a map of towns, roads and woods."
            draggable={false}
            fetchPriority="high"
            src={start}
            {...stylex.props(styles.still, !(isCovered || load === "failed") && styles.uncovered)}
          />
        </Stack>
      </Stack>
      {load === "asks" || load === "open" ? (
        <Button
          label={load === "open" && !isPaused ? "Pause" : "Play"}
          onClick={() => {
            setIsPaused(load === "open" && !isPaused);
            if (load === "asks") setLoad("loading");
          }}
          variant="secondary"
          xstyle={styles.key}
        />
      ) : null}
    </Stack>
  );
}

/** Holds a texel of the board to whole device pixels, at a browser zoom the styles do not name. */
function useDeviceStep(region: { readonly current: HTMLElement | null }) {
  useLayoutEffect(() => {
    const read = () =>
      region.current?.style.setProperty("--step", `${1 / (window.devicePixelRatio || 1)}px`);
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, [region]);
}

/** Less data, or a slow line: the board loads when asked for. */
function asksForLessData(): boolean {
  const { connection } = navigator as Navigator & {
    connection?: { effectiveType?: string; saveData?: boolean };
  };
  return Boolean(connection?.saveData) || /2g/.test(connection?.effectiveType ?? "");
}

function whenIdle(run: () => void): () => void {
  let idle: number | undefined;
  const hasIdle = typeof window.requestIdleCallback === "function";
  const wait = () => {
    // Safari has no idle callback.
    idle = hasIdle
      ? window.requestIdleCallback(run, { timeout: 2000 })
      : window.setTimeout(run, 300);
  };
  if (document.readyState === "complete") wait();
  else window.addEventListener("load", wait, { once: true });
  return () => {
    window.removeEventListener("load", wait);
    if (idle === undefined) return;
    if (hasIdle) window.cancelIdleCallback(idle);
    else window.clearTimeout(idle);
  };
}

/** The map and the row over it for what overhangs its first, in texels. */
const COLUMNS = 336;
export const ROWS = 320;

/** How long the picture takes to come and go. */
export const COVER_MS = 400;

/** The windows without an enemy panel beside the board, as `Landing` lays them out. */
const NO_PANEL = "@media (width <= 1180px) or (height < 500px)";
const PHONE = pageLayout.uprightPhoneMedia;

const styles = stylex.create({
  stage: {
    position: "relative",
    gridColumn: { default: "2", [PHONE]: "1" },
    gridRow: { default: "1 / 3", [PHONE]: "2" },
    minInlineSize: 0,
    minBlockSize: 0,
    backgroundColor: awbrnVars.ink950,
    // Room for the key under a phone's board, before it is there.
    paddingBlockEnd: { default: 0, [PHONE]: "60px" },
  },
  region: {
    // A device pixel, which a texel is a whole number of.
    "--step": {
      default: "1px",
      "@media (min-resolution: 1.24dppx) and (max-resolution: 1.26dppx)": "0.8px",
      "@media (min-resolution: 1.49dppx) and (max-resolution: 1.51dppx)": "0.666667px",
      "@media (min-resolution: 1.74dppx) and (max-resolution: 1.76dppx)": "0.571429px",
      "@media (min-resolution: 1.99dppx) and (max-resolution: 2.01dppx)": "0.5px",
      "@media (min-resolution: 2.61dppx) and (max-resolution: 2.64dppx)": "0.380952px",
      "@media (min-resolution: 2.74dppx) and (max-resolution: 2.76dppx)": "0.363636px",
      "@media (min-resolution: 2.99dppx) and (max-resolution: 3.01dppx)": "0.333333px",
    },
    position: "relative",
    flexGrow: 1,
    minBlockSize: 0,
    // A phone's board is as wide as the phone.
    blockSize: {
      default: "auto",
      [PHONE]: `calc(${ROWS} * max(1px, round(down, 100vw / ${COLUMNS}, var(--step))))`,
    },
    overflow: "hidden",
    containerType: "size",
  },
  // The map and the row over it, in the most whole device pixels a texel that fit. A big window
  // shows no bigger than a match does.
  board: {
    "--texel": `clamp(1px, round(down, min(100cqw / ${COLUMNS}, 100cqh / ${ROWS}), var(--step)), 4px)`,
    position: "absolute",
    left: `round(calc(50cqw - ${COLUMNS / 2} * var(--texel)), var(--step))`,
    top: `round(calc(50cqh - ${ROWS / 2} * var(--texel)), var(--step))`,
    inlineSize: `calc(${COLUMNS} * var(--texel))`,
    blockSize: `calc(${ROWS} * var(--texel))`,
  },
  still: {
    position: "absolute",
    inset: 0,
    inlineSize: "100%",
    blockSize: "100%",
    maxInlineSize: "none",
    imageRendering: "pixelated",
    userSelect: "none",
    pointerEvents: "none",
    transitionProperty: "opacity",
    transitionDuration: `${COVER_MS}ms`,
  },
  uncovered: {
    opacity: 0,
  },
  // Off the map: at the foot of the enemy panel where the page has one.
  key: {
    position: "absolute",
    zIndex: 1,
    insetInlineStart: { default: "calc(100% + 16px)", [NO_PANEL]: "auto" },
    insetInlineEnd: { default: "auto", [NO_PANEL]: "12px" },
    insetBlockEnd: { default: "16px", [NO_PANEL]: "8px" },
    minBlockSize: "44px",
    backgroundColor: awbrnVars.ink900,
  },
});
