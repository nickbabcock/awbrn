import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";

/** The nav count of matches waiting on the player, with its words for assistive tech. */
export function AwaitingCount({ count, xstyle }: { count: number; xstyle?: stylex.StyleXStyles }) {
  if (count <= 0) return null;
  return (
    <>
      <Text type="inherit" xstyle={[styles.count, xstyle]}>
        {count}
      </Text>
      <VisuallyHidden>
        {count === 1 ? "1 match waits on you" : `${count} matches wait on you`}
      </VisuallyHidden>
    </>
  );
}

const styles = stylex.create({
  count: {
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
