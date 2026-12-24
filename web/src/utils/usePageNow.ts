import { rootRouteId, useHydrated, useLoaderData } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { clockTickMs } from "#/matches/match_clock.ts";

/**
 * The wall clock for text that counts, and a way to read it again.
 *
 * The first render of a page the server drew reads the time the server drew
 * it at, so a figure that shows seconds says the same on both sides and React
 * keeps the page. The browser's own clock takes over once it has mounted.
 */
export function usePageNow(): [now: number, refresh: () => void] {
  const isHydrated = useHydrated();
  const { renderedAt } = useLoaderData({ from: rootRouteId });
  const [now, setNow] = useState(() => (isHydrated ? Date.now() : renderedAt));
  const refresh = useCallback(() => setNow(Date.now()), []);
  useEffect(refresh, [refresh]);
  return [now, refresh];
}

/**
 * A clock for a list of deadlines, redrawn only as often as the nearest one
 * still ahead needs: a page of correspondence matches redraws once a minute,
 * and a live turn in its last minute ticks every second.
 */
export function useListNow(deadlines: readonly (number | null)[]): number {
  const [now, refresh] = usePageNow();
  const next = Math.min(
    ...deadlines.filter((deadline): deadline is number => deadline !== null && deadline > now),
  );

  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(refresh, clockTickMs(next - now));
    return () => clearTimeout(timer);
  }, [next, now, refresh]);

  return now;
}
