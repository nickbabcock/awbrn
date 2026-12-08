/**
 * What a refused moderation act tells the moderator.
 *
 * A server function refuses in one of two shapes: a `Response` thrown by a
 * permission check, which reaches the browser with its status, or an error
 * whose message is the text the server wrote. Both are read here. Anything
 * else falls back to the caller's own words.
 */
export function moderationFailure(error: unknown, fallback: string): string {
  const status = failureStatus(error);
  if (status === 403) return "That is beyond what your role may do";
  if (status === 401) return "Sign in again to do that";
  if (status === 404) return "It is no longer there";
  if (status === 409) return "Somebody changed it first; reload to see it";

  const message = error instanceof Error ? error.message : "";
  if (/forbidden/i.test(message)) return "That is beyond what your role may do";
  if (/open lobby/i.test(message)) return "That lobby is no longer open";
  if (/not found/i.test(message)) return "It is no longer there";
  if (/reason/i.test(message)) return "The reason is too short or too long";
  return fallback;
}

/** The HTTP status a refusal carries, or null when it carries none. */
export function failureStatus(error: unknown): number | null {
  if (error instanceof Response) return error.status;
  const message = error instanceof Error ? error.message : "";
  const match = /\b(401|403|404|409)\b/.exec(message);
  return match ? Number(match[1]) : null;
}
