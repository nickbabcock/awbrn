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
  | "match.matchmaker_wake_failed"
  | "match.ratings_wake_failed"
  | "match.result_record_failed"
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

function describeError(error: unknown): { error: string; errorName?: string; stack?: string } {
  if (error instanceof Error) {
    return {
      error: truncate(error.message, MAX_MESSAGE_LENGTH),
      errorName: error.name,
      stack: error.stack === undefined ? undefined : truncate(error.stack, MAX_STACK_LENGTH),
    };
  }
  return { error: truncate(String(error), MAX_MESSAGE_LENGTH) };
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
