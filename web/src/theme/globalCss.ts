import { defineGlobalStyles } from "@pandacss/dev";
import { armyCss } from "./armies.ts";

/** What an element looks like before it has a class. Panda's preflight goes first. */
export const globalCss = defineGlobalStyles({
  ...armyCss,

  html: {
    colorScheme: "dark",
    scrollbarColor: "{colors.rule.strong} transparent",
    caretColor: "{colors.text}",
    WebkitTapHighlightColor: "transparent",
    WebkitTextSizeAdjust: "none",
    textSizeAdjust: "none",
  },
  body: {
    minBlockSize: "100dvh",
    backgroundColor: "paper",
    color: "text",
    fontFamily: "ui",
    lineHeight: "1.5",
    overflowWrap: "break-word",
    WebkitFontSmoothing: "antialiased",
    MozOsxFontSmoothing: "grayscale",
  },
  "::selection": { backgroundColor: "mark", color: "mark.on" },

  "h1, h2, h3, h4, h5": { color: "text", textWrap: "balance" },
  h1: { textStyle: "h1" },
  h2: { textStyle: "h2" },
  h3: { textStyle: "h3" },
  h4: { textStyle: "h4" },
  h5: { textStyle: "h5", color: "text.secondary" },

  // A column head keeps its word whole.
  th: { overflowWrap: "normal" },

  hr: { borderColor: "rule" },

  // An icon keeps its size beside words that do not fit.
  svg: { flexShrink: "0" },

  "button, input, label": { lineHeight: "1.1" },
  "button, [role=button]": { cursor: "pointer" },
  ":disabled, [aria-disabled=true]": { cursor: "default" },
  textarea: { resize: "vertical" },
  "input, textarea": { "&::placeholder": { opacity: "1", color: "text.secondary" } },
  "[type=search]": {
    "&::-webkit-search-decoration, &::-webkit-search-cancel-button": { appearance: "none" },
  },

  // What takes focus shows the ring when the keyboard brought it there, and
  // none after a tap or a click.
  "[tabindex='-1']:focus": { outline: "none" },
  ":focus-visible, [tabindex='-1']:focus-visible": {
    outline: "2px solid {colors.mark}",
    outlineOffset: "2px",
  },
  ":target": { scrollMarginBlock: "5ex" },
});
