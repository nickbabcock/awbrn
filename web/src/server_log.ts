import type { CrashEvent } from "./crash_report.ts";

/**
 * Failures with nobody to tell: an alarm, a publish handed to `waitUntil`, a
 * notification. Each is one object with a fixed `event`, which Workers Logs
 * can search by.
 *
 * Fields carry ids only: no email, address, token or push endpoint. The
 * error's message is logged as it is, and a failed query's quotes the values
 * it was given, so do not report a query that carries one of those.
 */
export type FailureEvent =
  | CrashEvent
  | "match.ai_turn_eased"
  | "match.ai_turn_failed"
  | "match.alarm_failed"
  | "match.clock_failed"
  | "match.clock_read_failed"
  | "match.engine_crashed"
  | "match.log_read_failed"
  | "match.matchmaker_wake_failed"
  | "match.ratings_wake_failed"
  | "match.result_record_failed"
  | "match.review_failed"
  | "match.server_seats_failed"
  | "match.socket_failed"
  | "match.socket_open_failed"
  | "match.turn_announce_failed"
  | "match.turn_publish_failed"
  | "match.void_archive_failed"
  | "match.wake_time_failed"
  | "matchmaking.wake_failed"
  | "player.push_send_failed"
  | "player.socket_failed"
  | "ratings.announce_failed"
  | "ratings.drain_failed";

export type FailureFields = Record<string, string | number | boolean | null | undefined>;

const MAX_MESSAGE_LENGTH = 500;
const MAX_STACK_LENGTH = 2_000;

export function logFailure(event: FailureEvent, fields: FailureFields, error: unknown): void {
  console.error({ event, ...fields, ...describeError(error) });
}

interface ErrorFields {
  error: string;
  errorName?: string;
  stack?: string;
  cause?: string;
}

function describeError(error: unknown): ErrorFields {
  if (!(error instanceof Error)) return { error: truncate(String(error), MAX_MESSAGE_LENGTH) };

  const { message, name, stack, cause } = error;
  return {
    error: truncate(message, MAX_MESSAGE_LENGTH),
    errorName: name,
    stack: stack && truncate(stack, MAX_STACK_LENGTH),
    // D1 puts the underlying failure here.
    cause:
      cause === undefined
        ? undefined
        : truncate(cause instanceof Error ? cause.message : String(cause), MAX_MESSAGE_LENGTH),
  };
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
