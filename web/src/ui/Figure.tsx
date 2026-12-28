import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";

/** A counted or running number. `figureStyles.figure` gives the face without the element. */
export function Figure({
  children,
  size = "sm",
  tone = "inherit",
  xstyle,
}: {
  children: ReactNode;
  size?: "sm" | "lg";
  tone?: FigureTone;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <span {...stylex.props(figureStyles.figure, sizes[size], tones[tone], xstyle)}>{children}</span>
  );
}

export type FigureTone = "inherit" | "primary" | "secondary" | "warn";

export const figureStyles = stylex.create({
  figure: {
    fontFamily: awbrnVars.fontFigure,
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    letterSpacing: 0,
    lineHeight: 1.1,
    whiteSpace: "nowrap",
  },
});

const sizes = stylex.create({
  sm: { fontSize: awbrnVars.text12_5, fontWeight: 500 },
  lg: {
    fontSize: "26px",
    fontStretch: "62%",
    fontWeight: 850,
    letterSpacing: "0.01em",
    lineHeight: 1,
    wordSpacing: "0.15em",
  },
});

const tones = stylex.create({
  inherit: {},
  primary: { color: colorVars["--color-text-primary"] },
  secondary: { color: colorVars["--color-text-secondary"] },
  warn: { color: awbrnVars.warn },
});
