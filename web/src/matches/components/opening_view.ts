/** The board a view was opened for, and the scale it opened at. */
export interface OpenedBoard {
  board: unknown;
  scale: number;
}

/**
 * Whether the page opens the view for `board` at `scale`: once for each board, and again when
 * another scale suits the table while the viewer still has the one it opened at (`shown`).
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
