import { notFound } from "@tanstack/react-router";

/**
 * How a page tells a missing thing from a broken one.
 *
 * A server function says a thing does not exist in its message ("match not
 * found", "Map not found."), since an error crosses to the page with nothing
 * else. A route turns that, and an address that could never name anything,
 * into the router's not found, which is answered with a 404 rather than a 500.
 */

/** The not-found message as a page title ("Match not found"), or null for any other error. */
export function notFoundMessage(error: unknown): string | null {
  const message = error instanceof Error ? error.message.trim() : "";
  if (!/\bnot found\.?$/i.test(message)) return null;
  return message.charAt(0).toUpperCase() + message.slice(1).replace(/\.$/, "");
}

/** For a loader's catch: a not-found error becomes the router's not found; anything else is rethrown. */
export function rethrowAsNotFound(error: unknown): never {
  if (notFoundMessage(error) !== null) throw notFound();
  throw error;
}

/**
 * An address part that the schema refuses names nothing, so the page is not
 * found. Asking the server would only fail its validator, which is a 500.
 */
export function requireParam(
  schema: { safeParse(value: unknown): { success: boolean } },
  value: string,
): void {
  if (!schema.safeParse(value).success) throw notFound();
}
