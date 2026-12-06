/**
 * Which build of the site this code came from.
 *
 * The page, the worker and the match's durable object come out of one Vite
 * build, which defines it (vite.config.ts). A page left open across a deploy
 * still runs the last build, and it speaks the last build's protocol: its
 * socket is told to reload rather than fed messages it misreads.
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
