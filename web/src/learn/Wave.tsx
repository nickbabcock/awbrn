import type { CSSProperties } from "react";
import { css } from "#styled/css";
import type { At } from "./lesson.ts";

/** The army's color taking ground a tile at a time, outward from `from`. */
export function Wave({ from, ms, size: [width, height] }: { from: At; ms: number; size: At }) {
  const farthest = Math.max(from[0], width - 1 - from[0]) + Math.max(from[1], height - 1 - from[1]);
  return (
    <span
      aria-hidden="true"
      data-army="os"
      className={css(styles.wave)}
      style={{ gridTemplateColumns: `repeat(${width}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: width * height }, (_, at) => {
        const away = Math.abs((at % width) - from[0]) + Math.abs(Math.floor(at / width) - from[1]);
        const style: CSSProperties = { animationDelay: `${Math.round((away / farthest) * ms)}ms` };
        return <span key={at} className={css(styles.tile)} style={style} />;
      })}
    </span>
  );
}

const styles = {
  wave: css.raw({ position: "absolute", inset: "0", display: "grid" }),
  tile: css.raw({
    backgroundColor: "army.accent",
    animationName: { base: "take", _reducedMotion: "none" },
    animationDuration: "360ms",
    animationFillMode: "backwards",
  }),
};
