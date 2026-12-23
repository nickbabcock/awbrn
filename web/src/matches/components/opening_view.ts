/** The board a view was opened for, and the scale it opened at. */
export interface OpenedBoard {
  board: unknown;
  scale: number;
}

/**
 * Whether the page opens the view for `board` at `scale`, having opened it
 * last for `opened`: once for each board, and again when the table comes to
 * suit another scale while the viewer still has the one it opened at
 * (`shown`), as when a small window is made larger. A scale the viewer chose
 * stays, the whole map included, and nor does a turn ending open it again.
 * The engine keeps where the viewer was looking.
 */
export function opensView(
  opened: OpenedBoard | null,
  board: unknown,
  scale: number,
  shown: number | null,
): boolean {
  if (opened === null || opened.board !== board) return true;
  return opened.scale !== scale && shown !== null && Math.abs(shown - opened.scale) < 0.01;
}
