/** The board a view was opened for. */
export interface OpenedBoard {
  board: unknown;
}

/**
 * Whether the page opens the view for `board`, having opened it last for
 * `opened`: once for each board, and never again for the same one. A new
 * scale for the same board, such as a window moved to a screen of another
 * pixel ratio, leaves the view where the viewer has it, the whole map
 * included: the engine keeps that view on the new canvas. Nor does a turn
 * ending open it again: the viewer's zoom and the whole map stay as they
 * left them while the other side plays.
 */
export function opensView(opened: OpenedBoard | null, board: unknown): boolean {
  return opened === null || opened.board !== board;
}
