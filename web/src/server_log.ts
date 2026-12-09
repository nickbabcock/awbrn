/**
 * The failures nobody is shown.
 *
 * An alarm, a publish handed to `waitUntil`, a notification, a health check's
 * database probe: when one of these fails there is no one to tell, or the
 * answer deliberately says nothing of why, so the log is the only place it
 * shows. Each is written as one object with a fixed `event` name, so
 * Workers Logs can index its fields and a query (`event = "match.alarm_failed"`)
 * or a `wrangler tail --search` finds every one.
 *
 * Fields name the match, seat, pool or object involved and nothing about the
 * person: no email, address, token or push endpoint.
 */
export type FailureEvent =
  | "health.db_check_failed"
  | "match.ai_turn_failed"
  | "match.alarm_failed"
  | "match.clock_failed"
  | "match.clock_read_failed"
  | "match.matchmaker_wake_failed"
  | "match.ratings_wake_failed"
  | "match.result_record_failed"
  | "match.server_seats_failed"
  | "match.turn_announce_failed"
  | "match.turn_publish_failed"
  | "match.wake_time_failed"
  | "player.push_send_failed"
  | "ratings.announce_failed"
  | "ratings.drain_failed";

export type FailureFields = Record<string, string | number | boolean | null | undefined>;

/** How much of a message or stack is kept: enough to read, not a whole payload. */
const MAX_MESSAGE_LENGTH = 500;
const MAX_STACK_LENGTH = 2_000;

/** Report a failure as one structured error line. */
export function logFailure(event: FailureEvent, fields: FailureFields, error: unknown): void {
  console.error({ event, ...fields, ...describeError(error) });
}

interface ErrorFields {
  error: string;
  errorName?: string;
  stack?: string;
  cause?: string;
  retryable?: boolean;
  overloaded?: boolean;
  remote?: boolean;
}

/**
 * The flags a Durable Object call's error carries: whether the callee was
 * overloaded or reset and a retry is safe, which is what separates a busy
 * object from a bug.
 */
const DURABLE_OBJECT_FLAGS = ["retryable", "overloaded", "remote"] as const;

function describeError(error: unknown): ErrorFields {
  if (!(error instanceof Error)) {
    return { error: truncate(describeValue(error), MAX_MESSAGE_LENGTH) };
  }

  const fields: ErrorFields = {
    error: truncate(error.message, MAX_MESSAGE_LENGTH),
    errorName: error.name,
    stack: error.stack === undefined ? undefined : truncate(error.stack, MAX_STACK_LENGTH),
  };
  // D1 and other wrappers keep the underlying failure here.
  if (error.cause !== undefined) {
    const cause = error.cause instanceof Error ? error.cause.message : describeValue(error.cause);
    fields.cause = truncate(cause, MAX_MESSAGE_LENGTH);
  }
  for (const flag of DURABLE_OBJECT_FLAGS) {
    const value: unknown = (error as unknown as Record<string, unknown>)[flag];
    if (typeof value === "boolean") fields[flag] = value;
  }
  return fields;
}

/** A thrown value that is not an Error, as text: an object as its JSON. */
function describeValue(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch {
      // A cycle or a BigInt: fall back to its string form.
    }
  }
  return String(value);
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
