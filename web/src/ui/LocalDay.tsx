import { useHydrated } from "@tanstack/react-router";

const format = (timeZone?: string) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone });
const utc = format("UTC");
const local = format();

/**
 * A date on the viewer's own calendar (`Nov 12, 2026`). The server knows no
 * time zone, so its page and the hydration that must match it say the UTC day.
 */
export function LocalDay({ at }: { at: number | string }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{(useHydrated() ? local : utc).format(date)}</time>;
}
