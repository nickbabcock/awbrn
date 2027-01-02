import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  frontGround,
  frontKeyframes,
  type FrontArea,
  type FrontSide,
  type FrontStop,
} from "#/matches/components/moving_front.ts";
import { css } from "#styled/css";

/** How a front moves over its area. Without `stops` it stands where it is. */
export interface FrontMotion {
  area: FrontArea;
  /** Tiles deep, for a band that passes; all behind the front otherwise. */
  depth?: number;
  /** Fills its box once over, for ground that stays. Otherwise it holds its last shape. */
  endsWhole?: boolean;
  /** The row of the front's steps it starts at. */
  lagFrom?: number;
  lastsMs: number;
  side: FrontSide;
  stops: readonly FrontStop[];
}

/**
 * Ground on the move. `onMotion` hands over the running animations, for a press that ends them.
 */
export function Ground({
  children,
  factionCode,
  motion,
  onMotion,
}: {
  children?: ReactNode;
  /** The army whose ground it is, or null for nobody's. */
  factionCode: string | null;
  motion: FrontMotion;
  onMotion?: (running: Animation[]) => void;
}) {
  const edge = useRef<HTMLDivElement>(null);
  const rank = useRef<HTMLDivElement>(null);
  const held = useRef<HTMLDivElement>(null);

  // Set out before the first paint, and only once: whoever wants another
  // motion mounts another ground.
  useLayoutEffect(() => {
    const { area, depth, endsWhole = false, lagFrom, lastsMs, side, stops } = motion;
    const move = (layer: HTMLElement | null, behind: number, deep: number | undefined) =>
      layer?.animate(
        frontKeyframes(stops, (front) =>
          frontGround(area, side, front - behind, { depth: deep, lagFrom }),
        ),
        // Let go of, the layer is uncut: it would fill the screen until it is unmounted.
        { duration: lastsMs, fill: endsWhole ? "none" : "forwards" },
      );
    const running = [
      move(edge.current, 0, depth === undefined ? undefined : 1),
      move(rank.current, 1, depth === undefined ? undefined : depth - 1),
      move(held.current, 2, depth === undefined ? undefined : depth - 3),
    ].filter((animation) => animation !== undefined);
    onMotion?.(running);
    return () => {
      for (const animation of running) animation.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div
        aria-hidden="true"
        ref={edge}
        className={css({ display: "flex", flexDirection: "column" }, styles.layer, styles.edge)}
      />
      <div
        data-army={factionCode ?? undefined}
        aria-hidden="true"
        ref={rank}
        className={css({ display: "flex", flexDirection: "column" }, styles.layer, {
          backgroundColor: { base: "army.dark", _noArmy: "ink.950" },
          color: "inherit",
        })}
      />
      <div
        data-army={factionCode ?? undefined}
        ref={held}
        className={css({ display: "flex", flexDirection: "column" }, styles.layer, {
          backgroundColor: "army.accent",
          color: "army.on",
        })}
      >
        {children}
      </div>
    </>
  );
}

const styles = {
  layer: css.raw({ position: "absolute", inset: "0", overflow: "hidden" }),
  edge: css.raw({ backgroundColor: "mark" }),
};
