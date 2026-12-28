import { createLink } from "@tanstack/react-router";
import { forwardRef } from "react";
import { IconBack } from "#/ui/icons.tsx";
import { css } from "#styled/css";

interface BackHostProps {
  label: string;
  href?: string;
  className?: string;
  style?: React.CSSProperties;
}

const BackLinkHost = forwardRef<HTMLAnchorElement, BackHostProps>(function BackLinkHost(
  { className: _className, label, style: _style, ...props },
  ref,
) {
  return (
    <a ref={ref} {...props} className={css(styles.link)}>
      <IconBack size={20} />
      {label}
    </a>
  );
});

/** The way back on a page, above the title, named for where it goes. */
export const BackLink = createLink(BackLinkHost);

const BackKeyHost = forwardRef<HTMLAnchorElement, BackHostProps>(function BackKeyHost(
  { className: _className, label, style: _style, ...props },
  ref,
) {
  return (
    <a aria-label={label} ref={ref} {...props} className={css(styles.key)}>
      <IconBack size={24} />
    </a>
  );
});

/** The icon-only back key of a pushed screen, in the color of the ground it is on. */
export const BackKey = createLink(BackKeyHost);

const styles = {
  link: css.raw({
    display: "inline-flex",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: "1",
    minBlockSize: "44px",
    marginBlock: "var(--back-margin, -6px 8px)",
    marginInlineStart: "[-8px]",
    paddingInline: "[4px 12px]",
    backgroundColor: { base: "transparent", _hover: "paper.well", _active: "paper.well" },
    color: { base: "text.secondary", _hover: "text", _active: "text" },
    fontWeight: "600",
    textDecoration: "none",
  }),
  key: css.raw({
    display: "inline-grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "44px",
    blockSize: "44px",
    backgroundColor: {
      base: "transparent",
      _hover: "[color-mix(in srgb, currentColor 14%, transparent)]",
      _active: "[color-mix(in srgb, currentColor 14%, transparent)]",
    },
    color: "inherit",
  }),
};
