import { createLink } from "@tanstack/react-router";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { IconNext } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/** A list row that is one link. Put it in a `SheetRow` inside `SheetRows`. */
export const RouterListRow = createLink(function ListRow({
  end,
  hasChevron = true,
  media,
  meta,
  title,
  ...props
}: Omit<ComponentPropsWithRef<"a">, "children" | "className" | "title"> & {
  end?: ReactNode;
  hasChevron?: boolean;
  media?: ReactNode;
  meta?: ReactNode;
  title: ReactNode;
}) {
  return (
    <a {...props} className={css(styles.row)}>
      {media}
      <span className={css(styles.main)}>
        <b className={css(styles.title)}>{title}</b>
        {meta ? <span className={css(styles.meta)}>{meta}</span> : null}
      </span>
      {end}
      {hasChevron ? <IconNext className={css({ color: "text.tertiary" })} size={20} /> : null}
    </a>
  );
});

const styles = {
  row: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "3",
    minBlockSize: "64px",
    paddingBlock: "3",
    paddingInline: { base: "5", _phone: "4" },
    backgroundColor: { base: "transparent", _hover: "paper", _active: "paper" },
    color: "text",
    textDecoration: "none",
    transitionProperty: "background-color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
  main: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0.5",
    flexGrow: "1",
    minInlineSize: "0",
  }),
  title: css.raw({
    overflow: "hidden",
    fontWeight: "700",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  // The facts line may carry clocks and figures, which are never cut.
  meta: css.raw({ color: "text.secondary", fontSize: "13.5" }),
};
