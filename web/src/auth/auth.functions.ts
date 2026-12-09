import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { readClientSession } from "./auth.server";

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
