import { getCoFullArt } from "./co_full_art.ts";
import { css } from "#styled/css";

/** The pictures are drawn at this whole scale, which `standingHeight` measures at too. */
const SCALE = 2;

/**
 * A commander's full-body picture at a whole scale, its head's top at `x`, `y` in the nearest
 * positioned box, which crops it. Decorative: whoever draws it says the name.
 */
export function CoArt({
  coKey,
  facing,
  isOut = false,
  x = "52%",
  y = 12,
}: {
  coKey: string | null | undefined;
  facing: "left" | "right";
  /** An army out of the match: its commander loses their color. */
  isOut?: boolean;
  x?: string;
  y?: number;
}) {
  const art = getCoFullArt(coKey);
  if (art === null) return null;
  // The pictures face left; the other way round, the head is as far from the
  // other edge.
  const headX = facing === "left" ? art.head.x : art.width - art.head.x;
  return (
    <img
      alt=""
      draggable={false}
      height={art.height * SCALE}
      // Another commander's picture must not show this one's until it loads.
      key={art.url}
      src={art.url}
      width={art.width * SCALE}
      className={css(styles.art, facing === "right" && styles.flipped, isOut && styles.out)}
      style={{ left: `calc(${x} - ${headX * SCALE}px)`, top: `${y - art.head.y * SCALE}px` }}
    />
  );
}

const styles = {
  art: css.raw({
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
    pointerEvents: "none",
    userSelect: "none",
  }),

  flipped: css.raw({ transform: "scaleX(-1)" }),
  out: css.raw({ filter: "grayscale(1)", opacity: "0.6" }),
};
