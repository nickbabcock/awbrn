/**
 * The grade the site gives a map revision: a pennant with one letter. The
 * letter is the medal's accessible name, so it never rides on the color alone.
 */

import type { MapRank } from "#/maps/schemas.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

export function MapRankMedal({
  isUnrankedShown = false,
  rank,
  size,
  css: cssProp,
}: {
  isUnrankedShown?: boolean;
  rank: MapRank | null;
  size: "xs" | "sm" | "lg";
  css?: SystemStyleObject;
}) {
  if (rank === null && !isUnrankedShown) return null;

  return (
    <span
      aria-label={rank === null ? "Unranked" : `Rank ${rank}`}
      role="img"
      className={css(styles.medal, sizes[size], rank === null ? styles.none : tones[rank], cssProp)}
    >
      <span aria-hidden="true">{rank ?? "–"}</span>
    </span>
  );
}

const styles = {
  medal: css.raw({
    flexDirection: "column",
    display: "inline-grid",
    placeItems: "center",
    flexShrink: "0",
    clipPath: "polygon(0 0, 100% 0, 100% 78%, 50% 100%, 0 78%)",
    color: "text",
    fontStretch: "62%",
    fontWeight: "850",
    lineHeight: "1",
    wordSpacing: "normal",
  }),
  none: css.raw({ backgroundColor: "paper.well", color: "text.tertiary" }),
};

const tones = {
  S: css.raw({ backgroundColor: "gold", color: "ink.950" }),
  A: css.raw({ backgroundColor: "text", color: "ink.950" }),
  B: css.raw({ backgroundColor: "ink.300", color: "ink.950" }),
  C: css.raw({ backgroundColor: "ink.700" }),
};

const sizes = {
  xs: css.raw({ inlineSize: "22px", blockSize: "26px", paddingBlockEnd: "1", fontSize: "14" }),
  sm: css.raw({
    inlineSize: { base: "32px", _phone: "26px" },
    blockSize: { base: "42px", _phone: "34px" },
    paddingBlockEnd: { base: "[7px]", _phone: "1.5" },
    fontSize: { base: "18", _phone: "15" },
  }),
  lg: css.raw({
    inlineSize: "56px",
    blockSize: "64px",
    paddingBlockEnd: "[9px]",
    fontSize: "[32px]",
  }),
};
