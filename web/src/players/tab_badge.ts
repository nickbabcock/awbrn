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

const INK = "#131118";
const GRASS = "#c0e030";

/** The tank on a 16-pixel grid: hull, turret and gun, then the gaps in its tracks. */
const TANK =
  "M7 3h6v1h1v3h1v5h-1v1H2v-1H1V9h1V8h2V7h3V6H1V4h6z" +
  "M3 10h2v2H3zM7 10h2v2H7zM11 10h2v2h-2z";

/**
 * The brand mark: a tank on the board's grass.
 * The same picture is `public/favicon.svg`, the tab's icon before the page
 * runs, and `public/icon-192.png`, for push alerts and link previews.
 */
export function brandMarkSvg(badge = ""): string {
  // Under a badge the tank sits lower, so its gun stays in sight.
  const place = badge === "" ? "scale(2)" : "translate(0 4) scale(2)";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges">` +
    `<rect width="32" height="32" fill="${GRASS}"/>` +
    `<path transform="${place}" d="${TANK}" fill="${INK}" fill-rule="evenodd"/>` +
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
  return `data:image/svg+xml,${encodeURIComponent(brandMarkSvg(count > 0 ? countBadge(count) : ""))}`;
}

/** The count in the top right corner, with an ink edge on its two inner sides. */
function countBadge(count: number): string {
  const [width, fontSize] = count > MAX_DRAWN_COUNT ? [18, 11] : [14, 14];
  return (
    `<rect x="${30 - width}" width="${width + 2}" height="16" fill="${INK}"/>` +
    `<rect x="${32 - width}" width="${width}" height="14" fill="#ffffff"/>` +
    `<text x="${32 - width / 2}" y="7.2" fill="${INK}" font-family="system-ui, sans-serif" font-size="${fontSize}" font-weight="800" text-anchor="middle" dominant-baseline="central">${countLabel(count)}</text>`
  );
}
