import { defineSemanticTokens, defineTokens } from "@pandacss/dev";

/*
 * Front Line: ink and white, and every other color is an army's. Dark only.
 *
 * White fills at most one control per viewport, the next press (the primary
 * button). What is chosen, focused or a link is white too, but small.
 */

const named = <const K extends string>(names: readonly K[], value: (name: K) => string) =>
  Object.fromEntries(names.map((name) => [name, { value: value(name) }])) as Record<
    K,
    { value: string }
  >;

export const tokens = defineTokens({
  colors: {
    white: { value: "#ffffff" },
    transparent: { value: "transparent" },
    ink: {
      950: { value: "#0c0a12" },
      900: { value: "#131118" },
      850: { value: "#1f1c26" },
      800: { value: "#2c2934" },
      700: { value: "#3b3646" },
      600: { value: "#8f8b98" },
      300: { value: "#bdb9c6" },
      200: { value: "#d5d2dc" },
      100: { value: "#f1eff5" },
    },
  },
  fonts: {
    ui: { value: '"Archivo Variable", Archivo, ui-sans-serif, system-ui, sans-serif' },
  },
  // One step is 4px.
  spacing: named(
    // oxfmt-ignore
    ["0", "0.5", "1", "1.5", "2", "2.5", "3", "3.5", "4", "4.5", "5", "6", "7", "8", "10", "12"],
    (steps) => `${Number(steps) / 4}rem`,
  ),
  // Named by their pixels: the design sets type in half pixels.
  fontSizes: named(
    // oxfmt-ignore
    ["11", "11.5", "12", "12.5", "13", "13.5", "14", "14.5", "15", "15.5", "16", "17", "18", "20", "22", "24", "26"],
    (pixels) => `${pixels}px`,
  ),
  easings: {
    // Hover and selection step in two visible frames: halfway at once, then
    // there. `jump-none` would hold the old state and only delay a cut.
    step: { value: "steps(2, jump-start)" },
  },
  shadows: {
    // What floats over the page is edged in white; nothing casts a shadow.
    float: { value: "0 0 0 2px {colors.white}" },
  },
  sizes: {
    /** Content widths; the gutters sit outside them. */
    page: { value: "1240px" },
    pageNarrow: { value: "880px" },
    rail: { value: "392px" },
    topBar: { value: "52px" },
    tabBar: { value: "64px" },
    sheetHead: { value: "56px" },
  },
});

/**
 * Colors by role. An army's ground (`armyGround`) sets some of them again for
 * what stands on it, so give each its own value: one that points at another
 * would keep the page's.
 */
export const semanticTokens = defineSemanticTokens({
  colors: {
    paper: {
      DEFAULT: { value: "{colors.ink.900}" },
      well: { value: "{colors.ink.800}" },
    },
    sheet: { value: "{colors.ink.850}" },
    rule: {
      DEFAULT: { value: "{colors.ink.700}" },
      strong: { value: "{colors.ink.600}" },
    },
    text: {
      DEFAULT: { value: "{colors.white}" },
      body: { value: "{colors.ink.100}" },
      secondary: { value: "#cdc8d6" },
      tertiary: { value: "#aaa6b4" },
    },
    /** What is chosen, focused or a link. */
    mark: {
      DEFAULT: { value: "{colors.white}" },
      on: { value: "{colors.ink.900}" },
      wash: { value: "{colors.ink.700}" },
    },
    ok: { DEFAULT: { value: "#63d59f" }, wash: { value: "#1c3a2d" } },
    warn: { DEFAULT: { value: "#f4b73a" }, wash: { value: "#40321a" } },
    danger: { DEFAULT: { value: "#ff9a94" }, wash: { value: "#4a2226" } },
    gold: { value: "#f6c544" },
    scrim: { value: "rgba(12, 10, 18, 0.72)" },
    tint: {
      DEFAULT: { value: "rgba(255, 255, 255, 0.1)" },
      hover: { value: "rgba(255, 255, 255, 0.08)" },
      pressed: { value: "rgba(255, 255, 255, 0.16)" },
    },
    /**
     * The army named by the nearest `data-army` (`armies.ts`), or neutral ink.
     * `wash` grounds a whole card or row, `soft` fills a chip, and `text` stays
     * legible on both. The side whose turn it is fills with `accent`: `on` is
     * the text on it, and `dark` the ground its commander stands on.
     */
    army: {
      accent: { value: "{colors.ink.800}" },
      on: { value: "{colors.white}" },
      dark: { value: "{colors.ink.800}" },
      wash: { value: "{colors.ink.800}" },
      soft: { value: "{colors.ink.800}" },
      text: { value: "{colors.ink.100}" },
    },
  },
});
