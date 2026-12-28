/**
 * How the shell frames a screen that is not an ordinary page.
 *
 * - `pushed` (the match, the replay viewer, the map editor): nothing of the site around it, so
 *   the board has the window's whole height and the screen draws its own
 *   `BackKey`.
 * - `task` (match setup, a ranked pairing): the tab bar steps aside on a phone
 *   so the screen can dock its task dock.
 */
export function ShellMode({ mode }: { mode: "pushed" | "task" }) {
  return <span data-shell-mode={mode} hidden />;
}
