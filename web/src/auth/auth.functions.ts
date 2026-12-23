import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { resolveSignedIn } from "./actor.server.ts";
import { readClientSession } from "./auth.server";
import { toClientSession } from "./session.ts";

/**
 * The signed-in user, as page code sees them.
 *
 * The root loader reads this on every page, so it is in the HTML of every
 * server-rendered document. It returns the narrow `ClientSession` and never
 * better-auth's session, whose token, IP address, user agent and email
 * would otherwise sit in page source.
 */
export const getSessionFn = createServerFn({ method: "GET" }).handler(() => {
  return readClientSession(getRequest());
});

/**
 * The signed-in user, read past the session cookie's cache, for a page told
 * its session has ended. The answer also clears the cookies of a gone session.
 */
export const recheckSessionFn = createServerFn({ method: "GET" }).handler(async () => {
  const signedIn = await resolveSignedIn(getRequest());
  return toClientSession(signedIn?.session);
});
