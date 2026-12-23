import * as stylex from "@stylexjs/stylex";
import { createContext } from "react";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";

/** Whose ground the sheets opened here stand on: the viewer's army in a match, or none. */
export const SheetArmy = createContext<string | null>(null);

/**
 * An army's ground under anything built from the page's own parts: the plates,
 * the wells and the quiet words take its colors, and the rules between rows go.
 */
export const armyGround = stylex.create({
  ground: (code: string) => ({
    "--color-paper": factionColorVar(code, "wash"),
    "--color-paper-well": factionColorVar(code, "soft"),
    "--color-sheet": factionColorVar(code, "wash"),
    "--color-rule": "transparent",
    "--color-rule-strong": factionColorVar(code, "text"),
    "--color-background-surface": factionColorVar(code, "wash"),
    "--color-background-muted": factionColorVar(code, "soft"),
    "--color-text-secondary": factionColorVar(code, "text"),
    "--color-text-tertiary": factionColorVar(code, "text"),
    "--color-text-on-ink": factionColorVar(code, "text"),
    "--color-text-on-ink-secondary": factionColorVar(code, "text"),
    backgroundColor: factionColorVar(code, "wash"),
    color: awbrnVars.textOnInkStrong,
  }),
  /** A bottom sheet's panel, whose grip stands on the head. */
  panel: (code: string) => ({
    "--color-background-surface": factionColorVar(code, "accent"),
    backgroundColor: factionColorVar(code, "wash"),
  }),
  /** The head of it, in the full color. */
  head: (code: string) => ({
    backgroundColor: factionColorVar(code, "accent"),
    color: factionColorVar(code, "on"),
  }),
});
