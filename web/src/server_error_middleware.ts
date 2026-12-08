import { isNotFound } from "@tanstack/react-router";
import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { isAPIError } from "better-auth/api";
import { SERVER_FAILURE_MESSAGE, UserFacingError } from "#/user_facing_error.ts";

/**
 * What a server function's failure may show the page.
 *
 * A thrown error is put into the page or the response as it is, so it passes
 * through only when it was written for the page: a `UserFacingError`, a
 * Response (a redirect, a 401 or a 403 here), a not-found, or a refusal from
 * the auth library, whose 4xx messages its own endpoints already send.
 * Anything else is logged with the request it failed and replaced with
 * `SERVER_FAILURE_MESSAGE`.
 */
export function pageSafeError(error: unknown, request: Request, serverFn: string): unknown {
  if (
    error instanceof UserFacingError ||
    error instanceof Response ||
    isNotFound(error) ||
    (isAPIError(error) && error.statusCode < 500)
  ) {
    return error;
  }
  // The path and not the URL: a GET's input, such as a private lobby's join
  // slug, rides in its query string.
  console.error(`Server function ${serverFn} failed:`, error, {
    method: request.method,
    path: new URL(request.url).pathname,
    ray: request.headers.get("cf-ray"),
  });
  return new Error(SERVER_FAILURE_MESSAGE);
}

/**
 * Keeps what a failed server function said on the server.
 *
 * Every server function runs inside this one, whether the browser called it
 * or a page rendering on the server did, so this is the one place a failure
 * leaves for the page.
 */
export const serverErrorMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next, serverFnMeta }) => {
    try {
      return await next();
    } catch (error) {
      throw pageSafeError(error, getRequest(), serverFnMeta.name);
    }
  },
);
