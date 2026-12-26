import { describe, expect, it } from "vitest";
import { invitePath, lobbyStatus } from "./lobby_status.ts";
import type { MatchParticipantSnapshot } from "./schemas.ts";

const HOST = "u1";

/** A seat taken in the order of its slot, by a person or else by the CPU. */
function seat(slotIndex: number, userId: string | null, ready: boolean): MatchParticipantSnapshot {
  const at = new Date(Date.UTC(2026, 7, 3, 0, slotIndex)).toISOString();
  return {
    userId,
    aiProfileId: userId === null ? "ai-medium-v2" : null,
    userName: userId === null ? "Medium CPU" : `Player ${userId}`,
    slotIndex,
    factionId: slotIndex + 1,
    coId: null,
    ready,
    outcome: null,
    joinedAt: at,
    updatedAt: at,
  };
}

const status = (maxPlayers: number, seats: MatchParticipantSnapshot[], viewer = HOST) =>
  lobbyStatus({ maxPlayers, participants: seats }, viewer);

describe("lobbyStatus", () => {
  it("waits for the seats still open first", () => {
    expect(status(2, [seat(0, HOST, false)])).toBe("Waiting for an opponent");
    expect(status(2, [seat(0, HOST, true)])).toBe("Waiting for an opponent");
    expect(status(4, [seat(0, HOST, true), seat(1, "u2", true)])).toBe(
      "Waiting for 2 more players",
    );
    expect(status(3, [seat(0, HOST, true), seat(1, null, true)])).toBe("Waiting for 1 more player");
  });

  it("says an opponent joined to the player who was there first, and only to them", () => {
    const seats = [seat(0, HOST, false), seat(1, "u2", false)];
    expect(status(2, seats)).toBe("Player u2 joined");
    expect(status(2, seats, "u2")).toBe("Waiting for you both");
  });

  it("says who a player who is not ready holds up", () => {
    expect(status(2, [seat(0, HOST, false), seat(1, "u2", true)])).toBe("Player u2 is ready");
    expect(status(2, [seat(0, HOST, false), seat(1, null, true)])).toBe("Ready when you are");
    expect(status(3, [seat(0, HOST, false), seat(1, "u2", true), seat(2, "u3", true)])).toBe(
      "Ready when you are",
    );
    expect(status(3, [seat(0, HOST, false), seat(1, "u2", true), seat(2, "u3", false)])).toBe(
      "Every seat is taken",
    );
  });

  it("names the one player a ready player waits on, and counts more", () => {
    expect(status(2, [seat(0, HOST, true), seat(1, "u2", false)])).toBe("Waiting for Player u2");
    expect(status(3, [seat(0, HOST, true), seat(1, "u2", false), seat(2, "u3", false)])).toBe(
      "Waiting for 2 players",
    );
    expect(status(2, [seat(0, HOST, true), seat(1, "u2", true)])).toBe("Everyone is ready");
  });

  it("takes a hotseat player's seats together", () => {
    expect(status(3, [seat(0, HOST, true), seat(1, "u2", true), seat(2, "u2", false)])).toBe(
      "Waiting for Player u2",
    );
    expect(status(2, [seat(0, HOST, true), seat(1, HOST, false)])).toBe("Ready when you are");
  });
});

describe("invitePath", () => {
  const lobby = { matchId: "m1", maxPlayers: 2, participants: [seat(0, HOST, false)] };

  it("links a public lobby plainly and a private one with its invite", () => {
    expect(invitePath({ ...lobby, isPrivate: false, joinSlug: null })).toBe("/matches/m1");
    expect(invitePath({ ...lobby, isPrivate: true, joinSlug: "s1" })).toBe("/matches/m1?join=s1");
  });

  it("gives no link that would not lead to a seat", () => {
    expect(invitePath({ ...lobby, isPrivate: true, joinSlug: null })).toBeNull();
    const participants = [seat(0, HOST, false), seat(1, "u2", false)];
    expect(invitePath({ ...lobby, participants, isPrivate: false, joinSlug: null })).toBeNull();
  });
});
