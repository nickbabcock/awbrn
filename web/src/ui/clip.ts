import { css } from "#styled/css";

/** Words that end in an ellipsis where their room does. */
export const oneLine = css.raw({
  display: "block",
  minInlineSize: "0",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const twoLines = css.raw({ lineClamp: "2" });
