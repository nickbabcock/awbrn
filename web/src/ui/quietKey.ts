import { css } from "#styled/css";

/** A key in the color of the ground it stands on, for any army's ground. */
export const quietKey = {
  outline: css.raw({
    minBlockSize: "44px",
    backgroundColor: {
      base: "transparent",
      _hover: "[color-mix(in srgb, currentColor 14%, transparent)]",
      _active: "[color-mix(in srgb, currentColor 14%, transparent)]",
    },
    borderColor: "currentColor",
    color: "inherit",
    fontWeight: "700",
    outlineColor: "currentColor",
  }),
  /** Ink on an army's bright ground. */
  ink: css.raw({
    minBlockSize: "48px",
    borderColor: "transparent",
    backgroundColor: { base: "ink.900", _hover: "ink.700", _active: "ink.700" },
    color: "text",
    fontWeight: "800",
  }),
};
