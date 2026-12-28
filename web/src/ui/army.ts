import { createContext } from "react";
import { css } from "#styled/css";

/** Whose ground the sheets opened here stand on: the viewer's army in a match, or none. */
export const SheetArmy = createContext<string | null>(null);

/**
 * An army's ground under anything built from the page's own parts, beside
 * `data-army`: the plates, the wells and the quiet words take its colors, and
 * the rules between rows go.
 */
export const armyGround = css.raw({
  "--colors-paper": "{colors.army.wash}",
  "--colors-paper-well": "{colors.army.soft}",
  "--colors-sheet": "{colors.army.wash}",
  "--colors-rule": "transparent",
  "--colors-rule-strong": "{colors.army.text}",
  "--colors-text-body": "{colors.army.text}",
  "--colors-text-secondary": "{colors.army.text}",
  "--colors-text-tertiary": "{colors.army.text}",
  backgroundColor: "army.wash",
  color: "text",
});

/** The head over that ground, in the full color. */
export const armyHead = css.raw({ backgroundColor: "army.accent", color: "army.on" });
