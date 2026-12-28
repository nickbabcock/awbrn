import { definePattern } from "@pandacss/dev";

// Panda prints each `transform` into styled-system, so it can use nothing from
// this file.

const align = { type: "property", value: "alignItems" } as const;
const justify = { type: "property", value: "justifyContent" } as const;
const gap = { type: "property", value: "gap" } as const;
const wrap = { type: "property", value: "flexWrap" } as const;

/** Layout with no look of its own. An element that has one says it all in `css()`. */
export const patterns = {
  stack: definePattern({
    jsxName: "Stack",
    properties: { align, justify, gap },
    transform: ({ align, justify, gap, ...rest }) => ({
      display: "flex",
      flexDirection: "column",
      alignItems: align,
      justifyContent: justify,
      gap,
      ...rest,
    }),
  }),
  hstack: definePattern({
    jsxName: "HStack",
    properties: { align, justify, gap, wrap },
    transform: ({ align, justify, gap, wrap, ...rest }) => ({
      display: "flex",
      alignItems: align,
      justifyContent: justify,
      gap,
      flexWrap: wrap,
      ...rest,
    }),
  }),
  visuallyHidden: definePattern({
    jsxName: "VisuallyHidden",
    jsxElement: "span",
    properties: {},
    transform: (rest) => ({
      position: "absolute",
      insetBlockStart: "0",
      insetInlineStart: "0",
      inlineSize: "1px",
      blockSize: "1px",
      margin: "[-1px]",
      overflow: "hidden",
      clip: "rect(0, 0, 0, 0)",
      whiteSpace: "nowrap",
      pointerEvents: "none",
      userSelect: "none",
      ...rest,
    }),
  }),
};
