import { BUILD_ID } from "#/build_id.ts";

/** What broke: the running engine, the engine as it started, or the page around it. */
export const CRASH_EVENTS = [
  "browser.engine_crashed",
  "browser.engine_unstarted",
  "browser.page_failed",
] as const;
export type CrashEvent = (typeof CRASH_EVENTS)[number];

export const CRASH_REPORT_PATH = "/api/crash-reports";
export const CRASH_MESSAGE_MAX = 500;
export const CRASH_STACK_MAX = 2_000;

export interface CrashReport {
  event: CrashEvent;
  message: string;
  stack?: string;
  /** The first part of the path only: the rest can name a match or a player. */
  page: string;
  build: string;
}

/**
 * What browsers say when a file did not arrive: the network failed, or a deploy
 * replaced the file under an open page. A worker's script that did not load
 * says nothing at all.
 */
const NOT_LOADED =
  /^$|failed to fetch|networkerror|load failed|error loading dynamically|importing a module script/i;

/** A page that keeps failing says so a few times, and each failure once. */
const MAX_REPORTS = 5;
const reported = new Set<string>();

/** Tell the server about a crash only this browser saw, for its log. */
export function reportCrash(
  event: CrashEvent,
  { message, stack }: { message: string; stack?: string },
): void {
  if (NOT_LOADED.test(message)) return;
  const key = `${event} ${message}`;
  if (reported.has(key) || reported.size >= MAX_REPORTS) return;
  reported.add(key);

  const report: CrashReport = {
    event,
    message: message.slice(0, CRASH_MESSAGE_MAX),
    stack: stack?.slice(0, CRASH_STACK_MAX),
    page: location.pathname.split("/")[1] ?? "",
    build: BUILD_ID,
  };
  fetch(CRASH_REPORT_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(report),
    // Still sent when the player leaves or reloads the broken page.
    keepalive: true,
  }).catch(() => {});
}

/** What was thrown, as plain text that can cross from the worker to the page. */
export function describeThrown(thrown: unknown): { message: string; stack?: string } {
  return thrown instanceof Error
    ? { message: `${thrown.name}: ${thrown.message}`, stack: thrown.stack }
    : { message: String(thrown) };
}
