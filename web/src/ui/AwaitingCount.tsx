import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

/** The nav count of matches waiting on the player, with its words for assistive tech. */
export function AwaitingCount({ count, css: cssProp }: { count: number; css?: SystemStyleObject }) {
  if (count <= 0) return null;
  return (
    <>
      <span className={css(styles.count, cssProp)}>{count}</span>
      <VisuallyHidden>
        {count === 1 ? "1 match waits on you" : `${count} matches wait on you`}
      </VisuallyHidden>
    </>
  );
}

const styles = {
  count: css.raw({
    display: "inline-grid",
    placeItems: "center",
    flexShrink: "0",
    fontVariantNumeric: "tabular-nums",
    lineHeight: "1",
    backgroundColor: "mark",
    color: "mark.on",
    minInlineSize: "20px",
    blockSize: "20px",
    paddingInline: "1.5",
    fontSize: "11.5",
    fontWeight: "700",
  }),
};
