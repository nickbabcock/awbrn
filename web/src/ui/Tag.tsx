import type { ReactNode } from "react";
import { css, cva } from "#styled/css";
import type { RecipeVariantProps } from "#styled/types";

/** A word that files the thing beside it: a map's kind, a player's standing. */
export function Tag({
  children,
  ...variants
}: { children: ReactNode } & RecipeVariantProps<typeof tag>) {
  return <span className={css(tag.raw(variants))}>{children}</span>;
}

const tag = cva({
  base: {
    display: "inline-block",
    maxInlineSize: "100%",
    blockSize: "22px",
    paddingInline: "2",
    overflow: "hidden",
    fontSize: "12",
    fontWeight: "650",
    letterSpacing: "0.02em",
    lineHeight: "22px",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    wordSpacing: "0.14em",
  },
  variants: {
    tone: {
      plain: { backgroundColor: "paper.well", color: "text.secondary" },
      staff: { backgroundColor: "[#4a2f51]", color: "[#eaacf8]" },
      ok: { backgroundColor: "ok.wash", color: "ok" },
      danger: { backgroundColor: "danger.wash", color: "danger" },
    },
  },
  defaultVariants: { tone: "plain" },
});
