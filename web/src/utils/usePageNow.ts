import { rootRouteId, useHydrated, useLoaderData } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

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
