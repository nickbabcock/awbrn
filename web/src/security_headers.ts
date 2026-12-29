/**
 * The headers every response the worker answers carries: pages, server
 * functions, API routes and the socket routes' refusals.
 *
 * Static files are served without running the worker and get theirs from
 * public/_headers instead.
 */

/** For responses that are not pages. A page gets `pageContentSecurityPolicy`. */
export const CONTENT_SECURITY_POLICY = "frame-ancestors 'none'";

/** 128 random bits, base64. Each page needs its own. */
export function createCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The content policy of a page whose inline scripts carry `nonce`.
 *
 * - worker-src: Pixi's blob: workers are started by the engine worker, whose
 *   static file has no policy, so they need no exception here.
 * - connect-src: some browsers' 'self' does not cover the site's own sockets.
 * - img-src: data: for CSS icons and the tab badge, blob: for small maps.
 * - style-src: StyleX and React write style="" attributes.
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
 * `cspNonce` is the nonce the page was rendered with.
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
    headers.set(
      "Content-Security-Policy",
      cspNonce && isHtml(headers)
        ? pageContentSecurityPolicy(request.url, cspNonce)
        : CONTENT_SECURITY_POLICY,
    );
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
