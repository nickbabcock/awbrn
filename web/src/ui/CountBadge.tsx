import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";

/**
 * The number reads as a bare number aloud, so pass `label` with what it counts
 * whenever the surrounding words do not already say it.
 */
export function CountBadge({
  count,
  label,
  xstyle,
}: {
  count: number;
  label?: string;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <Text
      aria-label={label}
      role={label ? "img" : undefined}
      type="inherit"
      xstyle={[styles.base, xstyle]}
    >
      {count}
    </Text>
  );
}

/** The nav count of matches waiting on the player, with its words for assistive tech. */
export function AwaitingCount({ count, xstyle }: { count: number; xstyle?: stylex.StyleXStyles }) {
  if (count <= 0) return null;
  return (
    <>
      <CountBadge count={count} xstyle={xstyle} />
      <VisuallyHidden>
        {count === 1 ? "1 match waits on you" : `${count} matches wait on you`}
      </VisuallyHidden>
    </>
  );
}

const styles = stylex.create({
  base: {
    display: "inline-grid",
    placeItems: "center",
    flexShrink: 0,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.onMark,
    minInlineSize: "20px",
    blockSize: "20px",
    paddingInline: spacingVars["--spacing-1-5"],
    fontFamily: awbrnVars.fontUi,
    fontSize: awbrnVars.textNav,
    fontWeight: 700,
  },
});
