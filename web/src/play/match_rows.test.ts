import { expect, it } from "vitest";
import type { MyMatchSummary } from "#/matches/schemas.ts";
import type { RankedOverview } from "#/matchmaking/ranked_overview.server.ts";
import { orderMatchRows, rankedMatchFacts, rowTitle } from "./match_rows.ts";

function match(
  matchId: string,
  phase: MyMatchSummary["phase"],
  {
    turnDeadlineAt = null,
    isOwed = false,
  }: { turnDeadlineAt?: string | null; isOwed?: boolean } = {},
): MyMatchSummary {
  return {
    matchId,
    name: matchId,
    phase,
    activeSlotIndex: phase === "active" ? (isOwed ? 0 : 1) : null,
    turnDeadlineAt,
    viewerParticipants: [{ slotIndex: 0, coId: 1, ready: !isOwed }],
  } as MyMatchSummary;
}

it("lists owed matches first, by deadline, then the rest by deadline and phase", () => {
  const ranked = {
    pools: [
      {
        pending: [{ matchId: "pairing", mapName: "Amber Valley", deadlineAt: "2026-01-02" }],
        inPlay: [],
      },
    ],
  } as unknown as RankedOverview;

  const rows = orderMatchRows(
    [
      match("draft", "draft"),
      match("lobby", "lobby"),
      match("theirs", "active", { turnDeadlineAt: "2026-01-01" }),
      match("owed lobby", "lobby", { isOwed: true }),
      match("turn later", "active", { turnDeadlineAt: "2026-01-03", isOwed: true }),
      match("pairing", "pending", { isOwed: true }),
      match("turn sooner", "active", { turnDeadlineAt: "2026-01-01", isOwed: true }),
    ],
    rankedMatchFacts(ranked),
  );

  expect(rows.map((row) => row.match.matchId)).toEqual([
    "turn sooner",
    "pairing",
    "turn later",
    "owed lobby",
    "theirs",
    "lobby",
    "draft",
  ]);
  expect(rowTitle(rows[1]!)).toBe("Ranked, Amber Valley");
});
