import { describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import {
  applyViewerVisibility,
  CLOSED_LOBBY_NAME,
  isOpenToWatch,
  maskClosedLobby,
  maskClosedLobbyFor,
} from "./match_visibility.ts";
import type { MatchParticipantSnapshot, MatchPhase, MatchSnapshot } from "./schemas.ts";

const VIEWER = "player-one";
const OPPONENT = "player-two";

function participant(
  userId: string,
  overrides: Partial<MatchParticipantSnapshot> = {},
): MatchParticipantSnapshot {
  return {
    userId,
    aiProfileId: null,
    userName: userId === VIEWER ? "Andy" : "Sami",
    slotIndex: userId === VIEWER ? 0 : 1,
    factionId: 1,
    coId: 5,
    ready: false,
    joinedAt: "2026-08-28T18:00:00.000Z",
    updatedAt: "2026-08-28T18:00:00.000Z",
    outcome: null,
    ...overrides,
  };
}

function pairing(phase: MatchPhase, overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    matchId: "m1",
    name: "Ranked async",
    phase,
    confirmationDeadlineAt: "2026-08-29T18:00:00.000Z",
    pool: "async",
    // The server makes the match for one of the two players, so the creator
    // fields hold a real name.
    creatorUserId: OPPONENT,
    creatorName: "Sami",
    mapId: "000000061748",
    mapRevision: 1,
    maxPlayers: 2,
    isPrivate: true,
    joinSlug: null,
    settings: {
      fogEnabled: false,
      startingFunds: 1000,
      hotseatEnabled: false,
      bannedCoIds: [],
      clock: { initialMs: 0, incrementMs: 0, maxBankMs: 0 },
    },
    createdAt: "2026-08-28T18:00:00.000Z",
    updatedAt: "2026-08-28T18:00:00.000Z",
    startedAt: null,
    completedAt: null,
    participants: [participant(VIEWER), participant(OPPONENT)],
    void: null,
    ...overrides,
  };
}

describe("a pending ranked pairing", () => {
  it("carries no trace of the other player", () => {
    const seen = applyViewerVisibility(pairing("pending"), VIEWER);
    const payload = JSON.stringify(seen);

    expect(payload).not.toContain("Sami");
    expect(payload).not.toContain(OPPONENT);
  });

  it("keeps the viewer's own seat whole", () => {
    const seen = applyViewerVisibility(pairing("pending"), VIEWER);
    const seat = seen.participants.find((entry) => entry.userId === VIEWER);

    expect(seat?.userName).toBe("Andy");
    expect(seat?.coId).toBe(5);
    expect(seat?.factionId).toBe(1);
  });

  it("hides the opponent's commander as well as their name", () => {
    const seen = applyViewerVisibility(pairing("pending"), VIEWER);
    const opponent = seen.participants.find((entry) => entry.userId !== VIEWER);

    expect(opponent?.coId).toBeNull();
    expect(opponent?.userName).toBe("Opponent");
  });

  it("still says whether the opponent is ready", () => {
    const snapshot = pairing("pending", {
      participants: [participant(VIEWER), participant(OPPONENT, { ready: true })],
    });
    const seen = applyViewerVisibility(snapshot, VIEWER);

    expect(seen.participants.find((entry) => entry.userId !== VIEWER)?.ready).toBe(true);
  });

  it("reveals both players once neither can refuse", () => {
    const snapshot = pairing("pending", {
      participants: [participant(VIEWER, { ready: true }), participant(OPPONENT, { ready: true })],
    });
    const seen = applyViewerVisibility(snapshot, VIEWER);

    expect(seen.participants.find((entry) => entry.userId === OPPONENT)?.userName).toBe("Sami");
    expect(seen.creatorName).toBe("Sami");
  });

  it("leaves an ordinary lobby alone", () => {
    const seen = applyViewerVisibility(pairing("lobby"), VIEWER);

    expect(seen.creatorName).toBe("Sami");
    expect(seen.participants.find((entry) => entry.userId === OPPONENT)?.userName).toBe("Sami");
  });
});

describe("a lobby", () => {
  it("seals the other seat's commander but says one is chosen", () => {
    const seen = applyViewerVisibility(pairing("lobby"), VIEWER);
    const opponent = seen.participants.find((entry) => entry.userId === OPPONENT);

    expect(opponent?.coId).toBeNull();
    expect(opponent?.isCoSealed).toBe(true);
    expect(opponent?.userName).toBe("Sami");
  });

  it("keeps the viewer's own commander", () => {
    const seen = applyViewerVisibility(pairing("lobby"), VIEWER);
    const seat = seen.participants.find((entry) => entry.userId === VIEWER);

    expect(seat?.coId).toBe(5);
    expect(seat?.isCoSealed).toBeUndefined();
  });

  it("does not seal a seat that has not chosen", () => {
    const seen = applyViewerVisibility(
      pairing("lobby", {
        participants: [participant(VIEWER), participant(OPPONENT, { coId: null })],
      }),
      VIEWER,
    );
    const opponent = seen.participants.find((entry) => entry.userId === OPPONENT);

    expect(opponent?.isCoSealed).toBeUndefined();
  });

  it("seals every commander from a spectator", () => {
    const seen = applyViewerVisibility(pairing("lobby"), null);

    expect(seen.participants.every((entry) => entry.coId === null && entry.isCoSealed)).toBe(true);
  });

  it("shows every commander once the match is active", () => {
    const seen = applyViewerVisibility(pairing("active"), VIEWER);

    expect(seen.participants.every((entry) => entry.coId === 5)).toBe(true);
  });
});

describe("isOpenToWatch", () => {
  it("keeps a ranked pairing from anyone outside it until both players confirm", () => {
    expect(isOpenToWatch(pairing("pending"))).toBe(false);
    expect(isOpenToWatch(pairing("cancelled"))).toBe(false);
  });

  it("opens a confirmed ranked match to anyone", () => {
    expect(isOpenToWatch(pairing("starting"))).toBe(true);
    expect(isOpenToWatch(pairing("active"))).toBe(true);
    expect(isOpenToWatch(pairing("completed"))).toBe(true);
  });

  it("keeps an invite-only match private", () => {
    expect(isOpenToWatch(pairing("active", { pool: null }))).toBe(false);
  });
});

describe("a closed lobby's name", () => {
  const closed = pairing("cancelled", { name: "a name to take down", pool: null });

  it("is replaced on its page for visitors, players and the host", () => {
    expect(maskClosedLobby(closed, null).name).toBe(CLOSED_LOBBY_NAME);
    expect(maskClosedLobby(closed, actorFromRole(OPPONENT, "user")).name).toBe(CLOSED_LOBBY_NAME);
  });

  it("is kept for staff", () => {
    expect(maskClosedLobby(closed, actorFromRole("staff", "moderator")).name).toBe(
      "a name to take down",
    );
  });

  it("is kept while the lobby is open, and for a canceled ranked pairing", () => {
    expect(maskClosedLobby(pairing("lobby", { pool: null }), null).name).toBe("Ranked async");
    expect(maskClosedLobby(pairing("cancelled"), null).name).toBe("Ranked async");
  });

  it("reads the actor only for a closed lobby, when the caller has not", async () => {
    const staff = async () => actorFromRole("staff", "moderator");
    const nobody = async () => null;
    expect((await maskClosedLobbyFor(closed, nobody)).name).toBe(CLOSED_LOBBY_NAME);
    expect((await maskClosedLobbyFor(closed, staff)).name).toBe("a name to take down");

    let reads = 0;
    const open = pairing("lobby", { pool: null });
    await maskClosedLobbyFor(open, async () => {
      reads += 1;
      return null;
    });
    expect(reads).toBe(0);
  });
});
