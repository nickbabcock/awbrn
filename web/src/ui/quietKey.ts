import * as stylex from "@stylexjs/stylex";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";

/** A key in the color of the ground it stands on, for any army's ground. */
export const quietKey = stylex.create({
  outline: {
    minBlockSize: "44px",
    borderRadius: 0,
    backgroundColor: {
      default: "transparent",
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: "color-mix(in srgb, currentColor 14%, transparent)",
      },
      ":active:not([aria-disabled='true'])": "color-mix(in srgb, currentColor 14%, transparent)",
    },
    borderColor: "currentColor",
    color: "inherit",
    fontWeight: 700,
    outlineColor: "currentColor",
  },
  /** Ink on an army's bright ground. */
  ink: {
    minBlockSize: "48px",
    borderColor: "transparent",
    borderRadius: 0,
    backgroundColor: {
      default: awbrnVars.ink900,
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: awbrnVars.ink700,
      },
      ":active:not([aria-disabled='true'])": awbrnVars.ink700,
    },
    color: awbrnVars.textOnInkStrong,
    fontWeight: 800,
  },
});
