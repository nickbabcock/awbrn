/**
 * Which build of the site this code came from.
 *
 * The page, the worker and the durable objects come out of one Vite build,
 * which defines it (vite.config.ts). A page left open across a deploy still
 * runs the last build, and it speaks the last build's protocol: its sockets,
 * the match's and the player's own, are told to reload rather than fed
 * messages it misreads.
 *
 * The dev server defines "dev", and the tests define none and read "dev": a
 * dev host tells no page to reload.
 */
declare const __AWBRN_BUILD_ID__: string | undefined;

export const DEV_BUILD_ID = "dev";

export const BUILD_ID: string =
  typeof __AWBRN_BUILD_ID__ === "string" ? __AWBRN_BUILD_ID__ : DEV_BUILD_ID;

/** The upgrade URL's parameter the page names its build in. */
export const BUILD_ID_PARAM = "build";

/**
 * Whether a page of build `page` (`null`: a page that names none, from before
 * builds were named) may talk to a host of build `host`. A dev host checks
 * nothing; any other host answers only its own build.
 */
export function isSameBuild(host: string, page: string | null): boolean {
  return host === DEV_BUILD_ID || page === host;
}

/**
 * The close code of a socket opened by a page of another build than the
 * host's: a tab left open across a deploy. Retrying cannot help, so the page
 * does not, and asks to be reloaded.
 */
export const SOCKET_STALE = 4009;

/** Tell the page on `ws` to reload, if it is still there to be told. */
export function closeStale(ws: WebSocket): void {
  try {
    ws.close(SOCKET_STALE, "a new version of the site is out");
  } catch {
    // Already closed.
  }
}

/**
 * The answer to an upgrade from a page that names no build, to a host of
 * `host`, or `null` to go on with it. Such a page is from before builds were
 * named: it reads no close code, and tries again at once after a socket that
 * opened. It is refused outright, so it never opens one, and waits longer
 * after each try. Refusing it asks nothing of the host's own build, so a
 * worker can, before it spends anything on the page.
 */
export function unnamedBuildUpgrade(host: string, request: Request): Response | null {
  const page = new URL(request.url).searchParams.get(BUILD_ID_PARAM);
  if (page !== null || isSameBuild(host, page)) return null;
  return new Response("A new version of the site is out", { status: 426 });
}

/**
 * The answer to an upgrade from a page of another build than `host`, or
 * `null` to go on with it. A page from another build would misread what this
 * one sends, so it is told with a close code it can read, which a refused
 * upgrade would not carry, and sent nothing else. Only a durable object,
 * which runs one build, asks: a worker of an older build than the page's may
 * still be serving it during a rollout. One that names no build is refused
 * as {@link unnamedBuildUpgrade} says.
 */
export function staleUpgrade(host: string, request: Request): Response | null {
  const unnamed = unnamedBuildUpgrade(host, request);
  if (unnamed !== null) return unnamed;
  if (isSameBuild(host, new URL(request.url).searchParams.get(BUILD_ID_PARAM))) return null;
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  closeStale(server);
  return new Response(null, { status: 101, webSocket: client });
}
