import type { ReactNode } from "react";
import { css, cva } from "#styled/css";
import type { RecipeVariantProps, SystemStyleObject } from "#styled/types";

/** A counted or running number. `figureStyles.figure` gives the face without the element. */
export function Figure({
  children,
  css: override,
  ...variants
}: { children: ReactNode; css?: SystemStyleObject } & RecipeVariantProps<typeof figure>) {
  return <span className={css(figure.raw(variants), override)}>{children}</span>;
}

const figure = cva({
  base: {
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    letterSpacing: "0",
    lineHeight: "1.1",
    whiteSpace: "nowrap",
  },
  variants: {
    size: {
      sm: { fontSize: "12.5", fontWeight: "500" },
      lg: {
        fontSize: "[26px]",
        fontStretch: "62%",
        fontWeight: "850",
        letterSpacing: "0.01em",
        lineHeight: "1",
        wordSpacing: "0.15em",
      },
    },
    tone: {
      inherit: {},
      primary: { color: "text" },
      secondary: { color: "text.secondary" },
      warn: { color: "warn" },
    },
  },
  defaultVariants: { size: "sm", tone: "inherit" },
});

export type FigureTone = "inherit" | "primary" | "secondary" | "warn";

export const figureStyles = {
  figure: css.raw({
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    letterSpacing: "0",
    lineHeight: "1.1",
    whiteSpace: "nowrap",
  }),
};
