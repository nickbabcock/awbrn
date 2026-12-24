import { describe, expect, it } from "vitest";
import {
  decodeMatchHistoryCursor,
  encodeMatchHistoryCursor,
  formatReportResult,
  formatSeatResultReason,
  opposingSeats,
  viewerOutcome,
} from "./match_history";
import type { MatchHistorySeat } from "./schemas";

function seat(overrides: Partial<MatchHistorySeat> = {}): MatchHistorySeat {
  return {
    slotIndex: 0,
    userId: "user-1",
    aiProfileId: null,
    userName: "Andy",
    factionId: 1,
    coId: null,
    outcome: null,
    placement: null,
    reason: null,
    ratingBefore: null,
    ratingAfter: null,
    ...overrides,
  };
}

describe("viewerOutcome", () => {
  it("reports the best outcome across the seats the viewer held", () => {
    const outcome = viewerOutcome([
      seat({ slotIndex: 0, outcome: "loss", reason: "rout" }),
      seat({ slotIndex: 1, outcome: "win" }),
    ]);
    expect(outcome).toBe("win");
  });

  it("prefers a draw to a loss", () => {
    const outcome = viewerOutcome([
      seat({ slotIndex: 0, outcome: "loss", reason: "resignation" }),
      seat({ slotIndex: 1, outcome: "draw", reason: "day-limit" }),
    ]);
    expect(outcome).toBe("draw");
  });

  it("is null when no seat has a recorded result", () => {
    expect(viewerOutcome([seat(), seat({ slotIndex: 1 })])).toBeNull();
  });
});

describe("match history cursors", () => {
  it("round-trips the completion time and match id", () => {
    const cursor = { completedAt: "2026-01-02T03:04:05.000Z", matchId: "abc123def4567" };
    expect(decodeMatchHistoryCursor(encodeMatchHistoryCursor(cursor))).toEqual(cursor);
  });

  it("rejects missing and malformed cursors", () => {
    expect(decodeMatchHistoryCursor(undefined)).toBeNull();
    expect(decodeMatchHistoryCursor("not json")).toBeNull();
    expect(decodeMatchHistoryCursor('{"completedAt":"","matchId":"abc123def4567"}')).toBeNull();
  });
});

describe("formatSeatResultReason", () => {
  it("reads a win with no reason as the surviving army", () => {
    expect(formatSeatResultReason("win", null)).toBe("Last army standing");
  });

  it("reads a missing reason on any other outcome as an unrecorded result", () => {
    expect(formatSeatResultReason("loss", null)).toBe("Result not recorded");
    expect(formatSeatResultReason(null, null)).toBe("Result not recorded");
  });

  it("names every reason the engine can record", () => {
    expect(formatSeatResultReason("loss", "rout")).toBe("Army destroyed");
    expect(formatSeatResultReason("loss", "hq-capture")).toBe("HQ captured");
    expect(formatSeatResultReason("loss", "lab-capture")).toBe("Lab captured");
    expect(formatSeatResultReason("win", "capture-limit")).toBe("Capture limit");
    expect(formatSeatResultReason("draw", "day-limit")).toBe("Day limit");
    expect(formatSeatResultReason("loss", "resignation")).toBe("Resigned");
    expect(formatSeatResultReason("loss", "timeout")).toBe("Timed out");
    expect(formatSeatResultReason("draw", "agreement")).toBe("Agreed draw");
  });
});

describe("opposingSeats", () => {
  it("keeps every seat the viewer did not hold, in order", () => {
    const seats = [
      seat({ slotIndex: 0 }),
      seat({ slotIndex: 1, userId: "user-2", userName: "Max" }),
      seat({ slotIndex: 2, userId: "user-3", userName: "Sami" }),
    ];
    expect(opposingSeats(seats, [0]).map((entry) => entry.userName)).toEqual(["Max", "Sami"]);
  });

  it("is empty when the viewer held every seat", () => {
    const seats = [seat({ slotIndex: 0 }), seat({ slotIndex: 1 })];
    expect(opposingSeats(seats, [0, 1])).toEqual([]);
  });
});

describe("formatReportResult", () => {
  const result = { isHotseat: false, placement: 1, seatCount: 2 };

  it("says how the match came out", () => {
    expect(formatReportResult({ ...result, outcome: "win" })).toEqual({
      label: "Won",
      isWin: true,
    });
    expect(formatReportResult({ ...result, outcome: "draw" })).toEqual({
      label: "Draw",
      isWin: false,
    });
    expect(formatReportResult({ ...result, outcome: null }).label).toBe("No result");
  });

  it("gives a loss among more than two armies as the place finished", () => {
    expect(formatReportResult({ ...result, outcome: "loss", placement: 2, seatCount: 4 })).toEqual({
      label: "2nd",
      isWin: false,
    });
    expect(
      formatReportResult({ ...result, outcome: "loss", placement: 13, seatCount: 16 }).label,
    ).toBe("13th");
    expect(formatReportResult({ ...result, outcome: "loss", placement: 2 }).label).toBe("Lost");
  });
});
