import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestUrl } from "@tanstack/react-start/server";

/**
 * What a tab, a search result and a shared link say about a page.
 *
 * Each route names itself with `pageHead`, and the root adds what every page
 * shares. The router keeps the deepest route's title and its `og:title`, so a
 * page only has to say what it is.
 */

export const SITE_NAME = "AWBRN";

export const SITE_DESCRIPTION =
  "Turn-based tactics in your browser. Join a lobby, play ranked or the CPU on a phone or at " +
  "a desk, and read back every finished match turn by turn.";

/** The square brand mark the notifications already use. */
const SITE_IMAGE_PATH = "/icon-192.png";

/**
 * The title for a page: its own name before the site's.
 *
 * A page names what it is and nothing a viewer could not already see on it, so
 * a match is "Match" and never the players in it.
 */
export function pageTitle(label?: string | null): string {
  const name = label?.trim();
  return name ? `${name} · ${SITE_NAME}` : SITE_NAME;
}

/** A route's `head()`: its title, and the same title for a link preview. */
export function pageHead(label?: string | null) {
  const title = pageTitle(label);
  return {
    meta: [{ title }, { property: "og:title", content: title }],
  };
}

/**
 * The page's own origin, which a link preview needs since it only follows an
 * absolute image address. The server reads it from the request it is
 * answering, so a preview names the host it was fetched from. A proxy's
 * `X-Forwarded-Proto` is ignored: the Worker's request already has the real
 * scheme, and a header from the client must not change what the page says.
 */
const siteOrigin = createIsomorphicFn()
  .server(() => getRequestUrl({ xForwardedProto: false }).origin)
  .client(() => window.location.origin);

/** What every page carries: the description and the link preview's card. */
export function siteHeadMeta() {
  return [
    { name: "description", content: SITE_DESCRIPTION },
    { property: "og:site_name", content: SITE_NAME },
    { property: "og:type", content: "website" },
    { property: "og:title", content: SITE_NAME },
    { property: "og:description", content: SITE_DESCRIPTION },
    { property: "og:image", content: `${siteOrigin()}${SITE_IMAGE_PATH}` },
    { name: "twitter:card", content: "summary" },
  ];
}
