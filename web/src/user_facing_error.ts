/**
 * A refusal written for the person whose request it turns down: a limit they
 * hit, a choice that is not theirs to make, a field they got wrong.
 *
 * It is the only error a server function throws whose message reaches the
 * page. Anything else arrives as `SERVER_FAILURE_MESSAGE`, and what it said
 * stays in the server's log (`server_error_middleware.ts`), because a failed
 * query, say, names the tables and columns it touched.
 */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

/** What the page is told when a server function fails for any other reason. */
export const SERVER_FAILURE_MESSAGE = "Something went wrong on the server. Try again in a moment.";

/**
 * A failed result as the error a server function throws.
 *
 * A 4xx is the request refused, in words written for the person who made
 * it. A 5xx is the server's own failure, and its message can be whatever a
 * caught error said, so it is kept from the page.
 */
export function resultError(error: { message: string; httpStatus: number }): Error {
  return error.httpStatus < 500 ? new UserFacingError(error.message) : new Error(error.message);
}
