import * as stylex from "@stylexjs/stylex";
import { getCoFullArt } from "./co_full_art.ts";

/**
 * A commander's full-body picture at a whole scale, its head's top at `x`, `y` in the nearest
 * positioned box, which crops it. Decorative: whoever draws it says the name.
 */
export function CoArt({
  coKey,
  facing,
  isOut = false,
  scale = 2,
  x = "52%",
  y = 12,
}: {
  coKey: string | null | undefined;
  facing: "left" | "right";
  /** An army out of the match: its commander loses their color. */
  isOut?: boolean;
  scale?: number;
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
      height={art.height * scale}
      // Another commander's picture must not show this one's until it loads.
      key={art.url}
      src={art.url}
      width={art.width * scale}
      {...stylex.props(
        styles.art,
        styles.at(`calc(${x} - ${headX * scale}px)`, `${y - art.head.y * scale}px`),
        facing === "right" && styles.flipped,
        isOut && styles.out,
      )}
    />
  );
}

const styles = stylex.create({
  art: {
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
    pointerEvents: "none",
    userSelect: "none",
  },
  at: (left: string, top: string) => ({ left, top }),
  flipped: {
    transform: "scaleX(-1)",
  },
  out: {
    filter: "grayscale(1)",
    opacity: 0.6,
  },
});
