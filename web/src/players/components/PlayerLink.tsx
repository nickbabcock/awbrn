import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { rowLink } from "#/ui/rowLink.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/**
 * A player's name as the way to their profile. It reads as the name until
 * hovered, so a list of names stays a list rather than a column of links.
 *
 * `reach` sets what the link covers: a 44px target around the name, only its own `line`, or
 * the whole positioned row. A long name ellipsizes inside the link, or the target is clipped.
 */
export function PlayerLink({
  children,
  onClick,
  reach = "target",
  userId,
  css: cssProp,
}: {
  children: ReactNode;
  onClick?: () => void;
  reach?: "target" | "line" | "row";
  userId: string;
  css?: SystemStyleObject;
}) {
  return (
    <Link
      onClick={onClick}
      params={{ playerId: userId }}
      to="/players/$playerId"
      data-row-link={reach === "row" ? "" : undefined}
      className={css(
        styles.link,
        reach === "row"
          ? rowLink
          : [styles.ring, styles.raised, reach === "target" && styles.target],
        cssProp,
      )}
    >
      {children}
    </Link>
  );
}

const styles = {
  link: css.raw({
    color: { base: "inherit", _hover: "mark" },
    fontWeight: "inherit",
    textDecorationLine: { base: "none", _hover: "underline" },
    textDecorationColor: "{colors.mark}",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
  }),
  ring: css.raw({
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  raised: css.raw({
    position: "relative",
    zIndex: "1",
    display: "block",
    inlineSize: "fit-content",
    maxInlineSize: "100%",
    minInlineSize: "0",
  }),
  target: css.raw({
    // Centered on the name, a short handle's target is still 44px wide.
    _before: {
      content: '""',
      position: "absolute",
      insetInlineStart: "50%",
      insetBlockStart: "50%",
      inlineSize: "max(calc(100% + 2 * {spacing.1.5}), 44px)",
      blockSize: "max(calc(100% + 2 * {spacing.3}), 44px)",
      transform: "translate(-50%, -50%)",
    },
  }),
};
