import { notFound } from "@tanstack/react-router";

/**
 * How a page tells a missing thing from a broken one.
 *
 * A server function says a thing does not exist in its message, since an
 * error crosses to the page with nothing else. A route turns that message,
 * and an address that could never name anything, into the router's not
 * found, which is answered with a 404 rather than a 500.
 */

/**
 * A "… not found" message as a page title ("Match not found"), or null for any
 * other error. This only decides what the error page draws; the status comes
 * from the loader.
 */
export function notFoundMessage(error: unknown): string | null {
  const message = error instanceof Error ? error.message.trim() : "";
  if (!/\bnot found\.?$/i.test(message)) return null;
  return message.charAt(0).toUpperCase() + message.slice(1).replace(/\.$/, "");
}

/**
 * For a loader's catch: the server function's error with exactly this message
 * becomes the router's not found, and anything else is rethrown as it was.
 *
 * The match is exact rather than "ends in not found": an internal failure that
 * happens to say "Map content not found" is a broken page, and it keeps its
 * 500 and its log line.
 */
export function notFoundOn(message: string): (error: unknown) => never {
  return (error) => {
    if (error instanceof Error && error.message === message) throw notFound();
    throw error;
  };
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
