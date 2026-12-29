/**
 * What a refused or failed moderation act tells the moderator.
 *
 * A server function refuses in one of two shapes: a `Response` thrown by a
 * permission check, which reaches the browser with its status, or an error
 * whose message is the text the server wrote. A sheet handed a refusal as a
 * value throws it as a `UserFacingError`. Every sheet that acts puts what went
 * wrong into words through `actRefusal`, so the console has one place that
 * reads a refusal.
 */

import { UserFacingError } from "#/user_facing_error.ts";

/** What an act was done to, which picks the words for a refusal. */
export type ActSubject = "account" | "map" | "lobby" | "match";

export interface ActRefusal {
  title: string;
  description: string;
  /**
   * The screen is out of date, or the act may have gone through: reading the
   * subject again is the way on, not trying again.
   */
  needsReload: boolean;
  /** Whether the act surely changed nothing, or may have gone through. */
  outcome: "unchanged" | "unknown";
}

/**
 * What to tell the moderator when an act threw. `act` says what would
 * have gone through, as in "the ban" or "the lobby closed".
 *
 * Only a refusal the server explains says nothing was changed. Any other
 * failure, a dropped connection or a server error, may have come after the
 * change was made, so it says the outcome is unknown.
 */
export function actRefusal(
  error: unknown,
  { act, subject }: { act: string; subject: ActSubject },
): ActRefusal {
  const status = failureStatus(error);
  const message = errorMessage(error);
  if (status === 401) {
    return {
      title: "Sign in again to do that",
      description: "Your session ended. Nothing was changed.",
      needsReload: false,
      outcome: "unchanged",
    };
  }
  if (status === 403 || /forbidden/i.test(message)) {
    return subject === "account"
      ? {
          title: "You can't act on this account",
          description: "Their rank may have changed since you opened them. Nothing was changed.",
          needsReload: true,
          outcome: "unchanged",
        }
      : {
          title: "You can't do that any more",
          description: "Your role may have changed since this was loaded. Nothing was changed.",
          needsReload: true,
          outcome: "unchanged",
        };
  }
  if (isAlreadyDone(error)) {
    return subject === "account"
      ? {
          title: "Their account changed a moment ago",
          description: "Someone else changed it first. Nothing was changed.",
          needsReload: true,
          outcome: "unchanged",
        }
      : subject === "lobby"
        ? {
            title: "That lobby is no longer open",
            description: "It closed or started before you got to it. Nothing was changed.",
            needsReload: true,
            outcome: "unchanged",
          }
        : {
            title: `The ${subject} changed a moment ago`,
            description: "Someone else changed it first. Nothing was changed.",
            needsReload: true,
            outcome: "unchanged",
          };
  }
  if (/reason/i.test(message)) {
    return {
      title: "The reason is too short or too long",
      description: "Nothing was changed.",
      needsReload: false,
      outcome: "unchanged",
    };
  }
  if (error instanceof UserFacingError) {
    return {
      title: error.message,
      description: "Nothing was changed.",
      needsReload: false,
      outcome: "unchanged",
    };
  }
  return {
    title: `We couldn't confirm ${act}`,
    description:
      subject === "account"
        ? "It may have gone through anyway. Reload player to see their standing."
        : "It may have gone through anyway. Reload to see where it stands.",
    needsReload: true,
    outcome: "unknown",
  };
}

/**
 * The server said the subject was already past the act: gone, already
 * hidden, or a lobby no longer open. So this act changed nothing.
 */
export function isAlreadyDone(error: unknown): boolean {
  const status = failureStatus(error);
  return status === 404 || status === 409;
}

/**
 * Whether a console read that failed is worth asking again: a dropped
 * connection or a server failure may pass next time, but a refusal, such as
 * a 404 for an id that matches nobody, will be the same answer, and the
 * screen would wait seconds on a skeleton to say so.
 */
export function retriesRead(failureCount: number, error: Error): boolean {
  const status = failureStatus(error);
  if (status !== null && status >= 400 && status < 500) return false;
  return failureCount < READ_RETRIES;
}

/** As many tries again as a query makes by default. */
const READ_RETRIES = 3;

/** The HTTP status a refusal carries, or null when it carries none. */
export function failureStatus(error: unknown): number | null {
  if (error instanceof Response) return error.status;
  const match = /\b(401|403|404|409)\b/.exec(errorMessage(error));
  return match ? Number(match[1]) : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "";
}
