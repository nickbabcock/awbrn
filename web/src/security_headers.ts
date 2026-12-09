/**
 * The headers every response the worker answers carries: pages, server
 * functions, API routes and the socket routes' refusals.
 *
 * Static files are served without running the worker and get theirs from
 * public/_headers instead.
 */

/**
 * The content policy of a response that brings none of its own: it only
 * refuses to be framed. A page also gets its full policy (below), built around
 * a nonce made for each request; that one is only reported for now, and once
 * it is enforced it takes this one's place on pages.
 */
export const CONTENT_SECURITY_POLICY = "frame-ancestors 'none'";

/**
 * Where browsers send a page's policy violations (`report-uri`).
 *
 * `report-uri` is what every browser sends today. The Reporting API's
 * `report-to` is left out: Chrome ignores `report-uri` when it is present, and
 * would then send nothing to an endpoint that is not HTTPS (a local preview).
 */
export const CSP_REPORT_PATH = "/api/csp-report";

/**
 * Whether a page's full policy is only reported, or enforced. Enforcing is a
 * change to this line, once the reports have stayed quiet for a while.
 */
export const PAGE_POLICY_HEADER: "Content-Security-Policy-Report-Only" | "Content-Security-Policy" =
  "Content-Security-Policy-Report-Only";

/** A fresh nonce for one page: 128 random bits, base64. */
export function createCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The full content policy for one page, whose inline scripts (the router's
 * hydration data) carry `nonce`.
 *
 * - Scripts: the site's own bundles and the page's nonce'd inline scripts.
 *   The engines compile WebAssembly, which needs 'wasm-unsafe-eval' but not
 *   'unsafe-eval'.
 * - Workers: the page starts only the engine worker, a bundle of the site.
 *   Pixi's blob: workers are started by the engine worker, under the worker's
 *   own policy (it has none, being a static file), not the page's.
 * - Connections: the site's own API and its sockets. `wss:` to the page's own
 *   host is named outright, for browsers whose 'self' does not cover it.
 * - Images: data: (CSS icons, the tab badge) and blob: (small maps drawn in the
 *   page) besides the site's own.
 * - Styles: StyleX writes its variables into style="" attributes, and React
 *   sets inline styles, so they need 'unsafe-inline'.
 *
 * No other origin is named: AWBW is only reached by the worker, never by the
 * page.
 */
export function pageContentSecurityPolicy(requestUrl: string | URL, nonce: string): string {
  const url = new URL(requestUrl);
  const socketOrigin = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    "worker-src 'self'",
    `connect-src 'self' ${socketOrigin}`,
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

/**
 * Powerful features no page of the site uses, refused to the site and to
 * anything it embeds. Fullscreen (the game surface) and the clipboard (copying
 * an invite link) are used and keep their default of the site's own pages.
 * Notifications and push are asked for through their own permission prompt,
 * which this header does not govern.
 */
export const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "browsing-topics=()",
  "camera=()",
  "display-capture=()",
  "geolocation=()",
  "gyroscope=()",
  "hid=()",
  "magnetometer=()",
  "microphone=()",
  "midi=()",
  "payment=()",
  "serial=()",
  "usb=()",
].join(", ");

/**
 * A year, for every subdomain. Every host under the site's domain must then
 * answer HTTPS, which is for the domain's owner to confirm before launch.
 * Preloading is left out: it is a promise to the browsers' preload list that
 * is slow to take back, and the owner should make it knowingly.
 */
export const STRICT_TRANSPORT_SECURITY = "max-age=31536000; includeSubDomains";

/**
 * For a response that says nothing of caching. A page carries the signed-in
 * player's session in its markup, so neither a shared cache nor the browser's
 * own may keep one. A response that may be kept (a map picture, a replay, an
 * AWBW lookup) says so itself and keeps what it says.
 */
export const DEFAULT_CACHE_CONTROL = "private, no-store";

/**
 * The response with the site's headers added; a socket's upgrade is left as it is.
 *
 * `cspNonce` is the nonce the page was rendered with. An HTML response then
 * also carries the page's full policy, built around it.
 */
export function withSecurityHeaders(
  request: Request,
  response: Response,
  cspNonce?: string,
): Response {
  // A 101 carries a socket, and a Response cannot be made again with one.
  if (response.status === 101 || response.webSocket) return response;

  const headers = new Headers(response.headers);

  // The page shares memory with its engine worker (SharedArrayBuffer), which a
  // browser allows only in a cross-origin isolated page.
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");

  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  }
  if (cspNonce && isHtml(headers)) {
    headers.set(PAGE_POLICY_HEADER, pageContentSecurityPolicy(request.url, cspNonce));
  }
  // For browsers that predate frame-ancestors.
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", PERMISSIONS_POLICY);

  // Browsers ignore the header over plain HTTP, so it is only sent where it
  // means something (and never to a local development server).
  if (new URL(request.url).protocol === "https:") {
    headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
  }

  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", DEFAULT_CACHE_CONTROL);
  }

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function isHtml(headers: Headers): boolean {
  return /^\s*text\/html\b/i.test(headers.get("Content-Type") ?? "");
}
