import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** A key's cap, and its name where the cap is a sign. */
const CAPS: Record<string, readonly [cap: string, name?: string]> = {
  alt: ["Alt"],
  backspace: ["⌫", "Backspace"],
  ctrl: ["Ctrl", "Control"],
  down: ["↓", "Down arrow"],
  end: ["End"],
  enter: ["↵", "Enter"],
  escape: ["Esc", "Escape"],
  left: ["←", "Left arrow"],
  right: ["→", "Right arrow"],
  shift: ["Shift"],
  space: ["Space"],
  tab: ["⇥", "Tab"],
  up: ["↑", "Up arrow"],
};

/** Keys to press, as `"e"` or `"ctrl+enter"`. */
export function Kbd({ css: override, keys }: { css?: SystemStyleObject; keys: string }) {
  const caps = keys
    .split("+")
    .map((key) => (key === "mod" ? modCap() : (CAPS[key] ?? ([key.toUpperCase()] as const))));
  return (
    <span
      aria-label={caps.map(([cap, name]) => name ?? cap).join(" + ")}
      className={css(styles.keys, override)}
      role="img"
    >
      {caps.map(([cap]) => (
        <kbd aria-hidden="true" className={css(styles.cap)} key={cap}>
          {cap}
        </kbd>
      ))}
    </span>
  );
}

/** The key that gives commands: Command on a Mac. */
function modCap(): readonly [cap: string, name?: string] {
  const isMac = typeof navigator !== "undefined" && /Mac|iP/.test(navigator.platform);
  return isMac ? ["⌘", "Command"] : CAPS.ctrl!;
}

const styles = {
  keys: css.raw({ display: "inline-flex", alignItems: "center", gap: "1", flexShrink: "0" }),
  cap: css.raw({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minInlineSize: "20px",
    blockSize: "20px",
    paddingInline: "1",
    borderBlockEndColor: "rule.strong",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "2px",
    backgroundColor: "tint",
    color: "text",
    fontFamily: "ui",
    fontSize: "13",
    fontWeight: "500",
    lineHeight: "1.4",
    userSelect: "none",
  }),
};
