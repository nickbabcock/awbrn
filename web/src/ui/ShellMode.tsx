import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { shellMarker } from "#/ui/shell.stylex.ts";

/**
 * How the shell frames a screen that is not an ordinary paper page.
 *
 * - `pushed` (the match, the replay viewer): nothing of the site around it, so
 *   the board has the window's whole height and the screen draws its own
 *   `BackKey`.
 * - `task` (match setup, a ranked pairing): the tab bar steps aside on a phone
 *   so the screen can dock its task dock.
 * - `tool` (the map editor): no footer, so the screen is exactly the window.
 */
export function ShellMode({ mode }: { mode: "pushed" | "task" | "tool" }) {
  // A marker is not a style, so it goes on as the class `stylex.props` gives
  // it rather than through `xstyle`.
  return <Stack as="span" data-shell-mode={mode} hidden {...stylex.props(shellMarker)} />;
}
