import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { MatchHistoryEntry, MatchHistorySeat } from "#/matches/schemas.ts";
import { FinishedBand } from "./FinishedBand.tsx";

// Both reach the server's functions, which a test in Node has none of.
vi.mock("#/play/useTable.ts", () => ({ seatArmy: () => ({ factionCode: "os", coKey: "andy" }) }));
vi.mock("#/maps/maps.queries.ts", () => ({
  mapCatalogEntryQueryOptions: () => ({ queryKey: ["map"], enabled: false }),
}));

const seat = (slotIndex: number, userId: string | null) =>
  ({ slotIndex, userId, userName: `Name ${slotIndex}`, factionId: 1, coId: 1 }) as MatchHistorySeat;

/** A finished match's markup, and where its links lead, in the order Tab takes them. */
async function bandOf(seats: MatchHistorySeat[], playerSlotIndexes: number[]) {
  const entry = {
    matchId: "m1",
    mapId: "map1",
    mapRevision: 1,
    mapName: "Isle",
    completedAt: "2026-12-01T00:00:00.000Z",
    playerSlotIndexes,
    seats,
  } as MatchHistoryEntry;
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: () => <FinishedBand entry={entry} /> }),
  });
  await router.load();
  const html = renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  // A link opened inside another would show here as two openings in a row.
  const tags = html.match(/<a\b|<\/a>/g) ?? [];
  expect(tags.every((tag, index) => tag === (index % 2 === 0 ? "<a" : "</a>"))).toBe(true);
  const links = Array.from(html.matchAll(/<a\b[^>]*\shref="([^"]*)"/g), ([, href]) => href);
  return { html, links };
}

it("links a finished match to its replay, then each opponent with an account", async () => {
  const seats = [seat(0, "me"), seat(1, "u1"), seat(2, null), seat(3, "u3")];
  const { links } = await bandOf(seats, [0]);
  expect(links).toEqual(["/matches/m1", "/players/u1", "/players/u3"]);
});

it("names no opponent of a hotseat match", async () => {
  const { html, links } = await bandOf([seat(0, "me"), seat(1, "me")], [0, 1]);
  expect(links).toEqual(["/matches/m1"]);
  expect(html).toContain('aria-label="Hotseat, Isle"');
  expect(html).not.toMatch(/against|Name 0/);
});
