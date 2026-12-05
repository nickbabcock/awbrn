/** A tile on the board, in surface pixels: its top-left corner and its side. */
export interface BoardTileBox {
  left: number;
  top: number;
  size: number;
}

/**
 * Where a panel about a tile stands: a whole tile clear of it, so the tile and
 * its neighbors stay in view, on the side of it with more board.
 *
 * Beside the tile first, toward the middle of the board; then above or below
 * it, toward the middle. The side toward the middle always has the more room,
 * so when it cannot hold the panel the far side cannot either. The panel's
 * top follows the tile's half of the board, so it opens into the room there
 * is. A board too small to clear the tile anywhere gets the panel in the
 * corner away from it. `inset` keeps the panel off the board's edge.
 */
export function placeBesideTile(
  tile: BoardTileBox,
  surface: { width: number; height: number },
  menu: { width: number; height: number },
  inset: number,
): { left: number; maxHeight: number; top: number } {
  const maxHeight = Math.max(surface.height - inset * 2, 0);
  const width = menu.width;
  const height = Math.min(menu.height, maxHeight);
  const gap = tile.size;
  const clampLeft = (left: number) =>
    Math.min(Math.max(left, inset), Math.max(surface.width - width - inset, inset));
  const clampTop = (top: number) =>
    Math.min(Math.max(top, inset), Math.max(surface.height - height - inset, inset));
  const middleX = tile.left + tile.size / 2;
  const middleY = tile.top + tile.size / 2;
  const isLeftHalf = middleX < surface.width / 2;
  const isTopHalf = middleY < surface.height / 2;

  const right = tile.left + tile.size + gap;
  const left = tile.left - gap - width;
  const fitsRight = right + width <= surface.width - inset;
  const fitsLeft = left >= inset;
  // Level with the tile, opening down from its top in the top half of the
  // board and up from its foot in the bottom half.
  const besideTop = clampTop(isTopHalf ? tile.top : tile.top + tile.size - height);
  if (isLeftHalf ? fitsRight : fitsLeft) {
    // A tile cut by the near edge can end inside the inset, and the panel a
    // tile clear of it with it.
    return { left: isLeftHalf ? clampLeft(right) : left, maxHeight, top: besideTop };
  }

  const below = tile.top + tile.size + gap;
  const above = tile.top - gap - height;
  const fitsBelow = below + height <= surface.height - inset;
  const fitsAbove = above >= inset;
  const across = clampLeft(middleX - width / 2);
  if (isTopHalf ? fitsBelow : fitsAbove) {
    return { left: across, maxHeight, top: isTopHalf ? clampTop(below) : above };
  }

  // Nowhere clears it: the corner of the board away from the tile.
  return {
    left: isLeftHalf ? clampLeft(surface.width) : clampLeft(0),
    maxHeight,
    top: isTopHalf ? clampTop(surface.height) : clampTop(0),
  };
}
