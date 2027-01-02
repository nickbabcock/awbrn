import { defineConfig } from "@pandacss/dev";
import { conditions } from "./src/theme/conditions.ts";
import { globalCss } from "./src/theme/globalCss.ts";
import { patterns } from "./src/theme/patterns.ts";
import { textStyles } from "./src/theme/textStyles.ts";
import { semanticTokens, tokens } from "./src/theme/tokens.ts";

/** Makes each property take the names of one kind of token. */
const takes = (values: string, properties: string[]) =>
  Object.fromEntries(properties.map((property) => [property, { values }]));

export default defineConfig({
  // Our own few utilities: preset-base would put brackets round every size.
  presets: [],
  preflight: true,
  include: ["./src/**/*.{ts,tsx}"],
  exclude: ["./src/**/*.test.{ts,tsx}", "./src/theme/**"],
  outdir: "styled-system",
  importMap: "#styled",
  jsxFramework: "react",
  jsxStyleProps: "minimal",
  shorthands: false,
  strictTokens: true,
  strictPropertyValues: true,
  validation: "error",
  conditions,
  globalCss,
  patterns,
  utilities: {
    // oxfmt-ignore
    ...takes("colors", [
      "color", "backgroundColor", "fill", "stroke", "outlineColor",
      "borderColor", "borderBlockStartColor", "borderBlockEndColor", "borderInlineStartColor", "borderInlineEndColor",
    ]),
    // oxfmt-ignore
    ...takes("spacing", [
      "gap", "rowGap", "columnGap",
      "padding", "paddingInline", "paddingInlineStart", "paddingInlineEnd", "paddingBlock", "paddingBlockStart", "paddingBlockEnd",
      "margin", "marginInline", "marginInlineStart", "marginInlineEnd", "marginBlock", "marginBlockStart", "marginBlockEnd",
    ]),
    ...takes("fontSizes", ["fontSize"]),
    ...takes("fonts", ["fontFamily"]),
    ...takes("easings", ["transitionTimingFunction", "animationTimingFunction"]),
    /** At most this many lines, the last ending in an ellipsis. */
    lineClamp: {
      values: { type: "string" },
      transform: (lines: string) => ({
        display: "-webkit-box",
        overflow: "hidden",
        WebkitBoxOrient: "vertical",
        WebkitLineClamp: lines,
      }),
    },
  },
  theme: {
    tokens,
    semanticTokens,
    textStyles,
    keyframes: {
      appear: { from: { opacity: "0" } },
      // Ark takes an overlay off the page when its leaving animation ends.
      vanish: { to: { opacity: "0" } },
      rise: { from: { transform: "translate3d(0, 100%, 0)" } },
      sink: { to: { transform: "translate3d(0, 100%, 0)" } },
      turn: { to: { transform: "rotate(360deg)" } },
      /** A figure that has just changed. */
      hit: { from: { transform: "scale(1.12)" } },
      waiting: { "50%": { opacity: "0.35" } },
      // The lessons: a commander steps in, leans in to speak, a goal fills, corners close on a
      // tile, and ground is taken in a flash.
      stepIn: { from: { transform: "translateX(calc(-105% * var(--to-board)))" } },
      lean: { "50%": { transform: "translateX(calc(16px * var(--to-board)))" } },
      speak: { from: { backgroundColor: "var(--said-by)" } },
      fill: { from: { clipPath: "inset(0 100% 0 0)" }, to: { clipPath: "inset(0)" } },
      take: {
        "0%": { opacity: "0" },
        "1%": { opacity: "1", filter: "brightness(1.8)" },
      },
      closeIn: { from: { opacity: "0", transform: "scale(3)" } },
    },
  },
});
