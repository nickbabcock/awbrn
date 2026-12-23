import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";
import { BOARD_LINE_PX } from "#/themes/boardLine.ts";

/*
 * Front Line: ink and white, and every other color is an army's. The theme is
 * dark only; the app pins <Theme mode="dark">.
 *
 * White fills at most one control per viewport, the next press (the primary
 * button). What is chosen, focused or a link is white too, but small.
 */

const ink = {
  950: "#0c0a12",
  900: "#131118",
  850: "#1f1c26",
  800: "#2c2934",
  700: "#3b3646",
  600: "#8f8b98",
  300: "#bdb9c6",
  200: "#d5d2dc",
  100: "#f1eff5",
} as const;

const WHITE = "#ffffff";

const paper = {
  ground: ink[900],
  well: ink[800],
  sheet: ink[850],
  rule: ink[700],
  ruleStrong: ink[600],
} as const;

const text = {
  primary: WHITE,
  secondary: "#cdc8d6",
  tertiary: "#aaa6b4",
} as const;

const status = {
  ok: "#63d59f",
  okWash: "#1c3a2d",
  warn: "#f4b73a",
  warnWash: "#40321a",
  danger: "#ff9a94",
  dangerWash: "#4a2226",
  gold: "#f6c544",
  goldDim: "rgba(246, 197, 68, 0.22)",
  violet: "#b9abff",
} as const;

const FONT_UI = "Archivo Variable";
const FONT_UI_FALLBACKS = "Archivo, ui-sans-serif, system-ui, sans-serif";
/**
 * Hover and selection step in two visible frames: halfway at once, then there.
 * `jump-none` would hold the old state for the first frame and only delay a
 * cut.
 */
const STEP = "steps(2, jump-start)";

const SCRIM = "rgba(12, 10, 18, 0.72)";

/** What floats over the page is edged in white; nothing casts a shadow. */
const FLOAT_EDGE = `0 0 0 2px ${WHITE}`;
/** The shadow a board casts, without its line. */
const SHADOW_BOARD_DROP = "0 24px 60px -20px rgba(0, 0, 0, 0.8)";
const SHADOW_BOARD = `0 0 0 ${BOARD_LINE_PX}px ${ink[700]}, ${SHADOW_BOARD_DROP}`;
/**
 * A filter, not a box shadow: a map picture's mountains and towers rise above
 * the first tile row, so the shadow follows the sprites rather than the box.
 */
const SHADOW_BOARD_PICTURE = "drop-shadow(0 24px 40px rgba(0, 0, 0, 0.65))";
const HATCH_WELL =
  "repeating-linear-gradient(-45deg, transparent 0 6px, rgba(255, 255, 255, 0.06) 6px 12px)";

const STAMP_WHITE = WHITE;
const INK_HAIRLINE = "rgba(19, 17, 24, 0.14)";
const WELL_HAIRLINE = "rgba(255, 255, 255, 0.06)";

/** Corners cut one square pixel deep, like the board's art. */
const NOTCH =
  "polygon(0 6px, 6px 6px, 6px 0, calc(100% - 6px) 0, calc(100% - 6px) 6px, 100% 6px, 100% calc(100% - 6px), calc(100% - 6px) calc(100% - 6px), calc(100% - 6px) 100%, 6px 100%, 6px calc(100% - 6px), 0 calc(100% - 6px))";

const smallHeading = {
  fontFamily: "var(--font-family-body)",
  fontSize: "var(--text-13-size)",
  fontWeight: "750",
  lineHeight: "1.2",
  color: "var(--color-text-secondary)",
} as const;

/** Words are set wide, figures narrow, in the one family. */
const wideHeading = {
  fontStretch: "125%",
  letterSpacing: "-0.025em",
  textWrap: "balance",
} as const;

const field = {
  backgroundColor: ink[950],
  borderColor: paper.ruleStrong,
  borderStyle: "solid",
  borderWidth: "2px",
  borderRadius: "var(--radius-element)",
  boxShadow: "none",
} as const;

const sheet = {
  backgroundColor: paper.sheet,
  borderColor: "transparent",
  borderStyle: "solid",
  borderWidth: "1px",
  borderRadius: "var(--radius-container)",
  boxShadow: "none",
} as const;

const stepped = {
  transitionTimingFunction: STEP,
  transitionDuration: "90ms",
} as const;

/**
 * Army colors, from AWBW's own faction palette. `wash` grounds a whole card,
 * plate or ledger row, `soft` fills a chip, `field` is the stamp's ground
 * behind the commander, and `text` stays legible on `soft` and `wash`. The
 * side whose turn it is fills with `accent`: `on` is the text on it, and
 * `dark` the ground its commander stands on.
 */
const factionColors = (accent: string, on: string = ink[900]) => ({
  accent,
  on,
  dark: `color-mix(in oklab, ${accent} 82%, ${ink[950]})`,
  wash: `color-mix(in oklab, ${accent} 30%, ${ink[950]})`,
  soft: `color-mix(in oklab, ${accent} 42%, ${ink[950]})`,
  field: `color-mix(in oklab, ${accent} 45%, ${WHITE})`,
  text: `color-mix(in oklab, ${accent} 34%, ${WHITE})`,
});

const factionPalette = {
  os: factionColors("#ff4f4e"),
  bm: factionColors("#708cfe"),
  ge: factionColors("#61d05a"),
  yc: factionColors("#f0d204"),
  bh: factionColors("#74598a", WHITE),
  rf: factionColors("#c27184"),
  gs: factionColors("#979797"),
  bd: factionColors("#ad7e5f"),
  ab: factionColors("#fec078"),
  js: factionColors("#c4d7b4"),
  ci: factionColors("#2342ba", WHITE),
  pc: factionColors("#ff99cc"),
  tg: factionColors("#6cd9d0"),
  pl: factionColors("#a447d3", WHITE),
  ar: factionColors("#7a9d11"),
  wn: factionColors("#d4bf9f"),
  aa: factionColors("#84dfe8"),
  ne: factionColors("#6e6060", WHITE),
  sc: factionColors("#8cacbc"),
  uw: factionColors("#d47700"),
} as const;

const factionCardVariants = Object.fromEntries(
  Object.entries(factionPalette).map(([code, colors]) => [
    `variant:faction-${code}`,
    {
      backgroundColor: colors.wash,
    },
  ]),
);

/** The army colors as custom properties, addressable by code at runtime. */
const factionTokens = Object.fromEntries(
  Object.entries(factionPalette).flatMap(([code, colors]) =>
    Object.entries(colors).map(([role, value]) => [`--color-faction-${code}-${role}`, value]),
  ),
);

const factionTokenVariants = Object.fromEntries(
  Object.entries(factionPalette).map(([code, colors]) => [
    `color:faction-${code}`,
    {
      backgroundColor: colors.soft,
      borderColor: "transparent",
      color: colors.text,
    },
  ]),
);

/** Custom properties Astryx has no name for; StyleX reads them through `awbrnVars`. */
const frontLineTokens: Record<string, string> = {
  "--color-ink-950": ink[950],
  "--color-ink-900": ink[900],
  "--color-ink-850": ink[850],
  "--color-ink-800": ink[800],
  "--color-ink-700": ink[700],
  "--color-ink-600": ink[600],
  "--color-ink-300": ink[300],
  "--color-ink-200": ink[200],
  "--color-ink-100": ink[100],
  "--color-paper": paper.ground,
  "--color-paper-well": paper.well,
  "--color-sheet": paper.sheet,
  "--color-rule": paper.rule,
  "--color-rule-strong": paper.ruleStrong,
  "--color-text-tertiary": text.tertiary,
  "--color-text-on-ink": ink[100],
  "--color-text-on-ink-secondary": text.secondary,
  "--color-text-on-ink-strong": WHITE,
  "--color-stamp-violet": status.violet,
  "--color-ok": status.ok,
  "--color-warn": status.warn,
  "--color-danger": status.danger,
  "--color-power-gold": status.gold,
  "--color-power-gold-dim": status.goldDim,
  "--shadow-board": SHADOW_BOARD,
  "--shadow-board-picture": SHADOW_BOARD_PICTURE,
  "--hatch-well": HATCH_WELL,
  "--color-stamp-white": STAMP_WHITE,
  "--color-ink-hairline": INK_HAIRLINE,
  "--color-well-hairline": WELL_HAIRLINE,
  "--shadow-stamp":
    "drop-shadow(0 0 0.75px rgba(12, 10, 18, 0.55)) drop-shadow(0 1px 1.5px rgba(12, 10, 18, 0.3))",
  "--ease-step": STEP,
  // Astryx eases what leaves on its own curve; here it steps like the rest.
  "--ease-exit": STEP,
  // Menus, popovers and tooltips (Astryx layers) enter over the fast-max duration.
  "--duration-fast-max": "120ms",
  "--spacing-2-5": "0.625rem",
  "--spacing-3-5": "0.875rem",
  "--spacing-4-5": "1.125rem",
  "--spacing-5-5": "1.375rem",
  "--text-nav-size": "11.5px",
  "--text-micro-size": "11px",
  // Pixels, not Astryx's rem steps, so a screen that names one keeps its size exactly.
  "--text-11-5-size": "11.5px",
  "--text-12-size": "12px",
  "--text-12-5-size": "12.5px",
  "--text-13-size": "13px",
  "--text-13-5-size": "13.5px",
  "--text-14-size": "14px",
  "--text-14-5-size": "14.5px",
  "--text-15-size": "15px",
  "--text-15-5-size": "15.5px",
  "--text-16-size": "16px",
  "--text-17-size": "17px",
  "--text-title-size": "20px",
  "--size-current-mark": "3px",
  "--size-sheet-head": "56px",
};

/** Width comes from `font-stretch` on the heading component. */
const TYPE_TOKENS = {
  "--text-heading-1-size": "40px",
  "--text-heading-1-weight": "900",
  "--text-heading-1-leading": "1",
  "--text-heading-2-size": "20px",
  "--text-heading-2-weight": "900",
  "--text-heading-2-leading": "1.1",
  "--text-heading-3-size": "17px",
  "--text-heading-3-weight": "700",
  "--text-heading-3-leading": "1.25",
  "--text-heading-4-size": "15px",
  "--text-heading-4-weight": "700",
  "--text-heading-4-leading": "1.3",
  "--text-heading-5-size": "13px",
  "--text-heading-5-weight": "750",
  "--text-heading-5-leading": "1.2",
  "--text-heading-6-size": "13px",
  "--text-heading-6-weight": "750",
  "--text-heading-6-leading": "1.2",
  "--text-display-1-size": "40px",
  "--text-display-1-weight": "900",
  "--text-display-1-leading": "1",
  "--text-display-2-size": "30px",
  "--text-display-2-weight": "900",
  "--text-display-2-leading": "1",
  "--text-display-3-size": "20px",
  "--text-display-3-weight": "900",
  "--text-display-3-leading": "1.1",
  "--text-body-size": "15px",
  "--text-body-weight": "450",
  "--text-body-leading": "1.5",
  "--text-large-size": "17px",
  "--text-large-weight": "500",
  "--text-large-leading": "1.45",
  "--text-label-size": "14px",
  "--text-label-weight": "650",
  "--text-label-leading": "1.3",
  "--text-supporting-size": "13px",
  "--text-supporting-weight": "400",
  "--text-supporting-leading": "1.4",
  "--text-code-size": "13.5px",
  "--text-code-weight": "650",
  "--text-code-leading": "1.3",
} as const;

const PHONE_TYPE_TOKENS = {
  "--text-heading-1-size": "28px",
  "--text-heading-2-size": "18px",
  "--text-display-1-size": "28px",
  "--text-display-2-size": "24px",
  "--text-display-3-size": "18px",
} as const;

const ELEMENT_SIZES = {
  "--size-element-sm": "32px",
  "--size-element-md": "40px",
  "--size-element-lg": "48px",
} as const;
const COARSE_ELEMENT_SIZES = {
  "--size-element-sm": "44px",
  "--size-element-md": "44px",
  "--size-element-lg": "52px",
} as const;

const oneLineField = {
  ...field,
  "--size-element-md": COARSE_ELEMENT_SIZES["--size-element-md"],
} as const;

export const awbrnTheme = defineTheme({
  name: "awbrn",
  extends: neutralTheme,

  typography: {
    scale: { base: 15, ratio: 1.2 },
    body: {
      family: FONT_UI,
      fallbacks: FONT_UI_FALLBACKS,
      weight: "normal",
    },
    heading: {
      family: FONT_UI,
      fallbacks: FONT_UI_FALLBACKS,
      weight: "bold",
    },
    code: {
      family: FONT_UI,
      fallbacks: FONT_UI_FALLBACKS,
    },
  },

  // 720px and below is a phone; the rail drops below 1180px.
  adaptations: {
    widthBreakpoints: { sm: 640, md: 721, lg: 1024, xl: 1181, "2xl": 1536 },
    rules: [
      // The inherited touch rule rewrites the whole type scale for a touch
      // screen. Front Line keeps one scale, so this restores it on every coarse
      // pointer, and gives every target its 44px.
      {
        when: { pointer: "coarse" },
        value: { tokens: { ...TYPE_TOKENS, ...COARSE_ELEMENT_SIZES } },
      },
      {
        when: { width: { below: "md" } },
        value: { tokens: PHONE_TYPE_TOKENS },
      },
    ],
  },

  motion: {
    tempo: 0.75,
    fast: 90,
    medium: 120,
    slow: 240,
    ratio: 0.7,
    easing: STEP,
  },

  tokens: {
    // -- Ground and surfaces ----------------------------------------------
    "--color-background-body": paper.ground,
    "--color-background-surface": paper.sheet,
    "--color-background-card": paper.sheet,
    "--color-background-popover": paper.sheet,
    "--color-background-muted": paper.well,
    "--color-background-inverted": WHITE,

    // -- Accent -------------------------------------------------------------
    "--color-accent": WHITE,
    "--color-accent-muted": ink[700],
    "--color-on-accent": ink[900],
    "--focus-outline-color": WHITE,
    "--focus-outline-offset": "2px",

    "--color-neutral": "rgba(255, 255, 255, 0.1)",
    "--color-overlay": SCRIM,
    "--color-overlay-hover": "rgba(255, 255, 255, 0.08)",
    "--color-overlay-pressed": "rgba(255, 255, 255, 0.16)",
    "--color-tint-hover": WHITE,

    // -- Text ---------------------------------------------------------------
    "--color-text-primary": text.primary,
    "--color-text-secondary": text.secondary,
    "--color-text-disabled": text.tertiary,
    "--color-text-accent": WHITE,
    "--color-icon-primary": text.primary,
    "--color-icon-secondary": text.secondary,
    "--color-icon-disabled": paper.ruleStrong,
    "--color-icon-accent": WHITE,
    "--color-on-dark": WHITE,
    "--color-on-light": ink[900],

    // -- Rules ----------------------------------------------------------------
    "--color-border": paper.rule,
    "--color-border-emphasized": paper.ruleStrong,
    "--color-shadow": "rgba(12, 10, 18, 0.6)",
    "--color-skeleton": paper.well,
    "--color-track": paper.ruleStrong,

    // -- Status ---------------------------------------------------------------
    "--color-success": status.ok,
    "--color-success-muted": status.okWash,
    "--color-on-success": ink[900],
    "--color-error": status.danger,
    "--color-error-muted": status.dangerWash,
    "--color-on-error": ink[900],
    "--color-background-error-inverted": status.dangerWash,
    "--color-warning": status.warn,
    "--color-warning-muted": status.warnWash,
    "--color-on-warning": ink[900],
    "--color-info": WHITE,
    "--color-info-muted": ink[800],

    ...TYPE_TOKENS,
    ...ELEMENT_SIZES,

    // -- Shapes -------------------------------------------------------------------
    "--border-width": "1px",
    "--radius-inner": "0px",
    "--radius-element": "0px",
    "--radius-container": "0px",
    "--radius-page": "0px",
    "--radius-chat": "0px",

    // -- Depth --------------------------------------------------------------------
    "--shadow-low": "none",
    "--shadow-med": "none",
    "--shadow-high": FLOAT_EDGE,
    "--shadow-inset-hover": `inset 0 0 0 1px ${WHITE}`,
    "--shadow-inset-selected": `inset 0 0 0 1px ${WHITE}`,
    "--shadow-inset-success": "inset 0 0 0 1px rgba(99, 213, 159, 0.5)",
    "--shadow-inset-warning": "inset 0 0 0 1px rgba(244, 183, 58, 0.5)",
    "--shadow-inset-error": "inset 0 0 0 1px rgba(255, 154, 148, 0.5)",

    ...frontLineTokens,
    ...factionTokens,
  },

  components: {
    // -- The ground ---------------------------------------------------------
    "app-shell": {
      base: { backgroundColor: paper.ground },
    },
    // Astryx pins the header at z-index 1, under page content that stacks
    // itself (a map card's rank pennant sits at 2), so scrolled content painted
    // over the bar. It sits below the phone task dock and tab bar.
    "app-shell-header": {
      base: { backgroundColor: ink[900], zIndex: "10" },
    },
    "layout-content": {
      base: { backgroundColor: "transparent" },
    },

    // -- Buttons: keys --------------------------------------------------------
    button: {
      base: {
        ...stepped,
        borderStyle: "solid",
        borderWidth: "2px",
        borderRadius: "var(--radius-element)",
        boxShadow: "none",
        fontFamily: "var(--font-family-body)",
        fontWeight: "750",
        letterSpacing: "normal",
        textTransform: "none",
        "--button-focus-offset": "2px",
      },
      "size:sm": { fontSize: "var(--text-13-5-size)" },
      "size:md": { fontSize: "var(--text-14-5-size)" },
      "size:lg": { fontSize: "var(--text-16-size)" },
      // The next press: solid white on a lip that a press pushes flat. The
      // cut corners clip an outer focus ring, so this one is ink, inside.
      "variant:primary": {
        backgroundColor: WHITE,
        borderStyle: "none",
        color: ink[900],
        boxShadow: `inset 0 -5px 0 ${ink[300]}`,
        clipPath: NOTCH,
        fontWeight: "850",
        fontStretch: "112%",
        "--button-focus-offset": "-9px",
        "--focus-outline-color": ink[900],
        ":active": { boxShadow: "none" },
      },
      "variant:secondary": {
        backgroundColor: "transparent",
        borderColor: WHITE,
        color: WHITE,
      },
      "variant:ghost": {
        backgroundColor: "transparent",
        borderColor: "transparent",
        color: text.secondary,
      },
      "variant:destructive": {
        backgroundColor: "transparent",
        borderColor: status.danger,
        color: status.danger,
      },
    },

    // -- Placeholders: nothing pulses ------------------------------------------
    skeleton: {
      base: {
        backgroundColor: paper.well,
        opacity: "1",
        animationName: "none",
      },
    },

    // -- Sheets ----------------------------------------------------------------
    card: {
      base: sheet,
      "variant:muted": {
        backgroundColor: paper.well,
        borderColor: "transparent",
        boxShadow: "none",
      },
      "variant:transparent": {
        backgroundColor: "transparent",
        borderColor: "transparent",
        boxShadow: "none",
      },
      "variant:well": {
        backgroundColor: paper.well,
        borderColor: "transparent",
        boxShadow: "none",
      },
      "variant:ink": {
        backgroundColor: ink[900],
      },
      ...factionCardVariants,
    },
    "selectable-card": {
      base: {
        ...stepped,
        backgroundColor: "transparent",
        borderColor: paper.ruleStrong,
        borderStyle: "solid",
        borderWidth: "2px",
        borderRadius: "var(--radius-element)",
        boxShadow: "none",
      },
      "selected:true": {
        backgroundColor: ink[700],
        borderColor: WHITE,
      },
    },
    "clickable-card": {
      base: { ...stepped, ...sheet },
    },
    section: {
      "variant:section": sheet,
      "variant:muted": {
        backgroundColor: paper.well,
        borderRadius: "var(--radius-container)",
        boxShadow: "none",
      },
    },
    banner: {
      base: {
        borderStyle: "solid",
        borderWidth: "1px",
        borderRadius: "var(--radius-container)",
        boxShadow: "none",
      },
      "status:error": {
        backgroundColor: status.dangerWash,
        borderColor: status.danger,
        color: WHITE,
      },
      "status:success": {
        backgroundColor: status.okWash,
        borderColor: status.ok,
        color: WHITE,
      },
    },
    dialog: {
      base: {
        backgroundColor: paper.sheet,
        borderStyle: "none",
        borderRadius: "var(--radius-container)",
        boxShadow: FLOAT_EDGE,
      },
    },
    "bottom-sheet": {
      base: {
        backgroundColor: paper.sheet,
        borderTopLeftRadius: "0px",
        borderTopRightRadius: "0px",
        boxShadow: FLOAT_EDGE,
      },
    },
    popover: {
      base: {
        backgroundColor: paper.sheet,
        borderStyle: "none",
        borderRadius: "var(--radius-container)",
        boxShadow: FLOAT_EDGE,
      },
    },
    tooltip: {
      base: {
        backgroundColor: ink[900],
        color: WHITE,
        borderRadius: "var(--radius-inner)",
        boxShadow: FLOAT_EDGE,
      },
    },
    "empty-state": {
      base: {
        backgroundColor: paper.sheet,
        borderColor: paper.ruleStrong,
        borderStyle: "dashed",
        borderWidth: "1px",
        borderRadius: "var(--radius-container)",
        boxShadow: "none",
      },
    },
    "empty-state-title": {
      base: {
        // The sheet reads from the left, its title included.
        alignSelf: "flex-start",
        fontSize: "18px",
        fontWeight: "700",
      },
    },

    // -- Type --------------------------------------------------------------------
    heading: {
      "level:1": wideHeading,
      "level:2": wideHeading,
      "level:3": { fontStretch: "100%" },
      "level:4": { fontStretch: "100%" },
      "level:5": smallHeading,
      "level:6": smallHeading,
    },
    text: {
      "color:danger": { color: status.danger },
      "color:tertiary": { color: text.tertiary },
      "color:on-ink": { color: ink[100] },
      "color:on-ink-secondary": { color: text.secondary },
      "type:supporting": {
        color: "var(--color-text-secondary)",
        letterSpacing: "normal",
        textTransform: "none",
      },
      "type:label": {
        letterSpacing: "normal",
        textTransform: "none",
      },
      "type:code": {
        fontStretch: "87.5%",
        fontVariantNumeric: "tabular-nums",
      },
    },
    code: {
      base: {
        backgroundColor: paper.well,
        borderStyle: "none",
        borderRadius: "var(--radius-inner)",
        fontFamily: "var(--font-family-code)",
        fontStretch: "87.5%",
        fontSize: "var(--text-13-5-size)",
      },
    },
    link: {
      base: {
        textUnderlineOffset: "3px",
        textDecorationThickness: "1px",
      },
    },

    // -- Rows -------------------------------------------------------------------
    "metadata-list": {
      base: { borderTop: `1px solid ${paper.rule}` },
    },
    "metadata-list-item": {
      base: { borderBottom: `1px solid ${paper.rule}` },
    },
    list: {
      base: { ...sheet, overflow: "hidden" },
    },
    "list-item": {
      base: { borderBottom: `1px solid ${paper.rule}` },
    },
    "table-header-cell": {
      base: smallHeading,
    },

    "toggle-button": {
      base: { ...stepped },
      "isPressed:true": {
        backgroundColor: WHITE,
        borderColor: WHITE,
        color: ink[900],
        boxShadow: "none",
      },
    },

    // -- Chips and marks ------------------------------------------------------------
    badge: {
      base: {
        borderStyle: "none",
        borderRadius: "var(--radius-inner)",
        fontFamily: "var(--font-family-body)",
        fontSize: "var(--text-nav-size)",
        fontWeight: "700",
        fontVariantNumeric: "tabular-nums",
        letterSpacing: "normal",
        textTransform: "none",
      },
    },
    // The fill sits on the neutral color so Astryx's named colors keep theirs.
    token: {
      base: {
        borderStyle: "none",
        borderRadius: "var(--radius-inner)",
        fontFamily: "var(--font-family-body)",
        fontSize: "var(--text-12-size)",
        fontWeight: "650",
        letterSpacing: "0.02em",
        wordSpacing: "0.14em",
      },
      // One size on every pointer: the coarse rule's 44px controls would
      // otherwise make a 36px tag.
      "size:sm": { height: "22px", paddingInline: "8px" },
      "color:default": {
        backgroundColor: paper.well,
        color: text.secondary,
      },
      ...factionTokenVariants,
    },
    "status-dot": {
      base: { borderStyle: "none" },
    },

    // -- Pixel art: never round or smooth a sprite -----------------------------------
    avatar: {
      base: {
        borderStyle: "none",
        imageRendering: "pixelated",
      },
    },
    thumbnail: {
      base: {
        backgroundColor: ink[900],
        borderStyle: "none",
        borderRadius: "var(--radius-element)",
        boxShadow: `inset 0 0 0 1px ${ink[700]}`,
        imageRendering: "pixelated",
      },
    },

    // -- Fields -----------------------------------------------------------------------
    "field-label": {
      base: {
        color: text.primary,
        fontWeight: "var(--text-label-weight)",
      },
    },
    "segmented-control": {
      base: {
        backgroundColor: paper.well,
        borderColor: paper.rule,
        borderStyle: "solid",
        borderWidth: "1px",
        borderRadius: "var(--radius-element)",
        boxShadow: "none",
        gap: "3px",
        padding: "3px",
      },
    },
    "segmented-control-item": {
      base: {
        ...stepped,
        borderStyle: "none",
        borderRadius: "var(--radius-inner)",
        boxShadow: "none",
        color: text.secondary,
        fontWeight: "600",
        letterSpacing: "normal",
        textTransform: "none",
      },
      selected: {
        backgroundColor: WHITE,
        color: ink[900],
      },
    },
    // A one-line field stands 44px on every pointer; buttons keep the 40px
    // control height.
    "text-input": { base: oneLineField },
    "number-input": { base: oneLineField },
    "text-area": { base: field },
    selector: { base: oneLineField },
    "file-input": {
      base: {
        ...field,
        borderStyle: "dashed",
      },
    },
    "checkbox-indicator": {
      base: {
        borderColor: paper.ruleStrong,
        borderRadius: "var(--radius-inner)",
      },
    },
    switch: {
      base: { ...stepped },
    },

    // -- Navigation ---------------------------------------------------------------------
    tab: {
      base: {
        ...stepped,
        color: text.secondary,
        fontWeight: "600",
        letterSpacing: "normal",
        textTransform: "none",
      },
      selected: { color: text.primary },
    },
    "tab-indicator": {
      base: {
        backgroundColor: WHITE,
      },
    },
    "dropdown-menu-item": {
      base: { ...stepped, fontWeight: "600" },
    },
  },
});
