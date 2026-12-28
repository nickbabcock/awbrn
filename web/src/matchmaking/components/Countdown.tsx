/*
 * A deadline that counts down while the player reads it.
 *
 * The confirmation window is the one clock in ranked play that runs against
 * the player while they decide, so a stale number would be a lie. The
 * component owns its own tick, and it ticks alone: nothing above it re-renders
 * each second.
 */

import { useEffect, useEffectEvent } from "react";
import { timeLeftFigure, timeLeftLabel } from "#/play/terms.ts";
import { TimeLeft } from "#/ui/TimeLeft.tsx";
import { useListNow } from "#/utils/usePageNow.ts";

export function Countdown({
  deadlineAt,
  note,
  onExpire,
  size = "row",
  tone = "default",
}: {
  deadlineAt: string;
  /** What the time is for: "to confirm". */
  note?: string;
  /** Called once when the deadline passes, so the page can ask what became of it. */
  onExpire?: () => void;
  size?: "row" | "stage";
  /** `urgent` while the window waits on the viewer; `theirs` once it waits on someone else. */
  tone?: "default" | "urgent" | "theirs";
}) {
  const deadlineMs = Date.parse(deadlineAt);
  const now = useListNow([deadlineMs]);
  const remaining = deadlineMs - now;

  const expire = useEffectEvent(() => onExpire?.());
  const isExpired = remaining <= 0;
  useEffect(() => {
    if (isExpired) expire();
  }, [isExpired]);

  return (
    <TimeLeft
      label={isExpired ? "Window closed" : timeLeftLabel(remaining)}
      note={isExpired ? undefined : note}
      size={size}
      tone={tone}
      value={timeLeftFigure(remaining)}
    />
  );
}
