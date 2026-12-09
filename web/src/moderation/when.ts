/**
 * Times on the moderation console, all in UTC, so the server's first paint and
 * the browser agree and staff in different places read the same clock.
 */

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const shortDayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });

/** `Tue 15 Dec, 14:02 UTC` */
export function formatWhen(iso: string): string {
  return `${dayFormat.format(new Date(iso))}, ${formatTime(iso)} UTC`;
}

/** `14:02` */
export function formatTime(iso: string): string {
  return iso.slice(11, 16);
}

/** `Tue 15 Dec`, with the year when it is not this one. */
export function formatDay(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const day = dayFormat.format(date);
  return date.getUTCFullYear() === now.getUTCFullYear() ? day : `${day} ${date.getUTCFullYear()}`;
}

/** `15 Dec` */
export function formatShortDay(iso: string): string {
  return shortDayFormat.format(new Date(iso));
}

/** `DEC` */
export function formatMonthWord(iso: string): string {
  return monthFormat.format(new Date(iso)).toUpperCase();
}

/** The UTC calendar day an instant falls on, to group rows by. */
export function dayKey(iso: string): string {
  return iso.slice(0, 10);
}
