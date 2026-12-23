/**
 * What the browser tab says while the player is looking somewhere else.
 *
 * Everything waiting on a player collapses to one number here, whatever page
 * or badge it came from, because a tab strip has room for one and a player
 * reading it wants to know whether to come back rather than what about.
 */

/** The largest number drawn as itself. Anything more is shown as `9+`. */
const MAX_DRAWN_COUNT = 9;

/** The title a tab carries, with what is waiting counted in front of it. */
export function tabTitle(baseTitle: string, count: number): string {
  return count > 0 ? `(${countLabel(count)}) ${baseTitle}` : baseTitle;
}

/** What a tab says, after any count, while it is the viewer's turn. */
const YOUR_TURN = "Your turn · ";

/**
 * The title with "Your turn" in it, after the count of what is waiting, or
 * without it: a viewer reading the past in another window is told their turn
 * came, as they are on the page.
 */
export function yourTurnTitle(title: string, isYourTurn: boolean): string {
  const count = /^\(\d+\+?\)\s+/.exec(title)?.[0] ?? "";
  let rest = title.slice(count.length);
  if (rest.startsWith(YOUR_TURN)) rest = rest.slice(YOUR_TURN.length);
  return `${count}${isYourTurn ? YOUR_TURN : ""}${rest}`;
}

/** A count as the tab draws it, kept to two characters. */
export function countLabel(count: number): string {
  return count > MAX_DRAWN_COUNT ? `${MAX_DRAWN_COUNT}+` : String(count);
}

/** The palette the icon is drawn in: ink, and the two armies the game opens with. */
const INK = "#131118";
const ORANGE_STAR = "#ff4f4e";
const BLUE_MOON = "#708cfe";

/**
 * The brand mark: a front line, two armies' ground meeting in steps of a tile.
 * The same picture is `public/favicon.svg`, the tab's icon before the page
 * runs, and the push alert's icon.
 */
export function brandMarkSvg(badge = ""): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges">` +
    `<rect width="32" height="32" fill="${INK}"/>` +
    `<path d="M0 0h20v8h-8v8h-4v8h8v8H0z" fill="${ORANGE_STAR}"/>` +
    `<path d="M24 0h8v32H20V20h-8v-8h12z" fill="${BLUE_MOON}"/>` +
    badge +
    `</svg>`
  );
}

/**
 * The tab icon, with the count on it in white when anything is waiting.
 *
 * It is drawn rather than fetched so that the number is part of the icon: a
 * badge laid over a loaded image would need a canvas, and would be blank for
 * as long as the image took to arrive.
 */
export function faviconDataUrl(count: number): string {
  const badge =
    count > 0
      ? `<rect x="13" width="19" height="18" fill="#ffffff" stroke="${INK}" stroke-width="2"/>` +
        `<text x="22.5" y="9.5" fill="${INK}" font-family="system-ui, sans-serif" font-size="${
          count > MAX_DRAWN_COUNT ? 10 : 13
        }" font-weight="800" text-anchor="middle" dominant-baseline="central">${countLabel(
          count,
        )}</text>`
      : "";
  return `data:image/svg+xml,${encodeURIComponent(brandMarkSvg(badge))}`;
}
