import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  frontGround,
  frontKeyframes,
  type FrontArea,
  type FrontSide,
  type FrontStop,
} from "#/matches/components/moving_front.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";

/** How a front moves over its area. Without `stops` it stands where it is. */
export interface FrontMotion {
  area: FrontArea;
  /** Tiles deep, for a band that passes; all behind the front otherwise. */
  depth?: number;
  /** The row of the front's steps it starts at. */
  lagFrom?: number;
  lastsMs: number;
  side: FrontSide;
  stops: readonly FrontStop[];
}

/**
 * Ground on the move: a white edge, a dark rank, then the army's own color
 * with what stands on it, which shows only where the ground is taken. The
 * area stays whole once the motion is over, or as the last stop leaves it
 * until whoever put it up takes it away.
 *
 * `onMotion` hands over the running animations, for a press that ends them.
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
    const { area, depth, lagFrom, lastsMs, side, stops } = motion;
    const move = (layer: HTMLElement | null, behind: number, deep: number | undefined) =>
      layer?.animate(
        frontKeyframes(stops, (front) =>
          frontGround(area, side, front - behind, { depth: deep, lagFrom }),
        ),
        { duration: lastsMs },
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
      <Stack aria-hidden="true" ref={edge} xstyle={[styles.layer, styles.edge]} />
      <Stack
        aria-hidden="true"
        ref={rank}
        xstyle={[
          styles.layer,
          styles.fill(
            factionCode ? factionColorVar(factionCode, "dark") : awbrnVars.ink950,
            "inherit",
          ),
        ]}
      />
      <Stack
        ref={held}
        xstyle={[
          styles.layer,
          styles.fill(
            factionCode ? factionColorVar(factionCode, "accent") : awbrnVars.ink800,
            factionCode ? factionColorVar(factionCode, "on") : awbrnVars.textOnInkStrong,
          ),
        ]}
      >
        {children}
      </Stack>
    </>
  );
}

const styles = stylex.create({
  layer: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
  },
  edge: {
    backgroundColor: awbrnVars.mark,
  },
  fill: (color: string, ink: string) => ({
    backgroundColor: color,
    color: ink,
  }),
});
