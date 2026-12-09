import { describe, expect, it } from "vitest";
import { userAndMatchKeys } from "#/auth/rate_limit.middleware.ts";
import { coRoster } from "#/co_roster.ts";
import { mapCatalogRequestSchema, mapSaveRequestSchema, MAP_NAME_MAX } from "#/maps/schemas.ts";
import { awbrnMapDocumentSchema, requestMapDocumentSchema } from "#/maps/map_document.ts";
import { awbwMapName } from "#/maps/maps.server.ts";
import { banUserRequestSchema } from "#/moderation/moderation.functions.ts";
import {
  defaultMatchClock,
  matchBrowseRequestSchema,
  matchCreateRequestSchema,
  matchMutationRequestSchema,
  matchSettingsSchema,
  matchSetupSchema,
  matchViewRequestSchema,
  matchVoidRequestSchema,
  MATCH_NAME_MAX,
  MAX_MATCH_SEATS,
  MAX_STARTING_FUNDS,
} from "./schemas.ts";

/**
 * Every number and string a request carries is held to what the game and the
 * screens can use, so an oversized or nonsensical value is refused at the
 * door rather than stored, or found when a match is built from it.
 */

const settings = {
  fogEnabled: false,
  startingFunds: 1000,
  hotseatEnabled: false,
  bannedCoIds: [],
  clock: defaultMatchClock,
};

const create = {
  name: "Riverside Duel",
  map: { mapId: "abc123def456", revision: 1 },
  isPrivate: false,
  settings,
};

function accepts(schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) {
  return schema.safeParse(value).success;
}

describe("a new match", () => {
  it("takes a name up to the limit, in its stored form", () => {
    expect(matchCreateRequestSchema.parse({ ...create, name: "  Two   Rivers " }).name).toBe(
      "Two Rivers",
    );
    expect(accepts(matchCreateRequestSchema, { ...create, name: "x".repeat(MATCH_NAME_MAX) })).toBe(
      true,
    );
    expect(
      accepts(matchCreateRequestSchema, { ...create, name: "x".repeat(MATCH_NAME_MAX + 1) }),
    ).toBe(false);
  });

  it("refuses a name made of what a reader cannot see", () => {
    expect(accepts(matchCreateRequestSchema, { ...create, name: "Duel\nRiver" })).toBe(true);
    expect(accepts(matchCreateRequestSchema, { ...create, name: "Duel \u202EreviR" })).toBe(false);
    expect(accepts(matchCreateRequestSchema, { ...create, name: "\u200B\u200B" })).toBe(false);
  });

  it("holds starting funds to the game's range", () => {
    const funds = (startingFunds: number) =>
      accepts(matchCreateRequestSchema, { ...create, settings: { ...settings, startingFunds } });
    expect(funds(0)).toBe(true);
    expect(funds(MAX_STARTING_FUNDS)).toBe(true);
    expect(funds(MAX_STARTING_FUNDS + 1)).toBe(false);
    // Over what the engine holds as a u32.
    expect(funds(2 ** 32)).toBe(false);
    expect(funds(-1)).toBe(false);
  });

  it("still reads a stored match whose funds are past the new ceiling", () => {
    expect(accepts(matchSettingsSchema, { ...settings, startingFunds: 5_000_000 })).toBe(true);
  });

  it("bounds every list it carries", () => {
    const seat = (slotIndex: number) => ({ slotIndex, profileId: "ai-easy-v2" });
    const seats = (count: number) => Array.from({ length: count }, (_, index) => seat(index));
    expect(accepts(matchCreateRequestSchema, { ...create, aiSeats: seats(2) })).toBe(true);
    expect(
      accepts(matchCreateRequestSchema, { ...create, aiSeats: seats(MAX_MATCH_SEATS + 1) }),
    ).toBe(false);
    expect(accepts(matchCreateRequestSchema, { ...create, aiSeats: [seat(MAX_MATCH_SEATS)] })).toBe(
      false,
    );

    const withSettings = (extra: object) =>
      accepts(matchCreateRequestSchema, { ...create, settings: { ...settings, ...extra } });
    expect(withSettings({ bannedCoIds: Array.from({ length: 65 }, () => 1) })).toBe(false);
    expect(withSettings({ bannedCoIds: [1, 1, 1] })).toBe(true);
    expect(
      withSettings({ seatBannedCoIds: Array.from({ length: MAX_MATCH_SEATS + 1 }, () => []) }),
    ).toBe(false);
    expect(withSettings({ seatBannedCoIds: [Array.from({ length: 65 }, () => 1)] })).toBe(false);
    expect(withSettings({ teams: Array.from({ length: MAX_MATCH_SEATS + 1 }, () => 1) })).toBe(
      false,
    );
    expect(withSettings({ unitBans: Array.from({ length: 65 }, () => "Infantry") })).toBe(false);
  });

  it("leaves room for every CO in the roster", () => {
    expect(coRoster.length).toBeLessThan(64);
    expect(Math.max(...coRoster.map((co) => co.awbwId))).toBeLessThanOrEqual(255);
  });
});

describe("lobby changes", () => {
  it("bounds seats, ids and join links", () => {
    const join = (extra: object) =>
      accepts(matchMutationRequestSchema, { action: "join", slotIndex: 0, factionId: 1, ...extra });
    expect(join({})).toBe(true);
    expect(join({ slotIndex: MAX_MATCH_SEATS })).toBe(false);
    expect(join({ factionId: 0 })).toBe(false);
    expect(join({ factionId: 256 })).toBe(false);
    expect(join({ joinSlug: "s".repeat(64) })).toBe(true);
    expect(join({ joinSlug: "s".repeat(65) })).toBe(false);

    expect(
      accepts(matchMutationRequestSchema, {
        action: "setSeatBans",
        slotIndex: 1,
        coIds: Array.from({ length: 65 }, () => 1),
      }),
    ).toBe(false);
    expect(
      accepts(matchMutationRequestSchema, { action: "updateParticipant", slotIndex: 0, coId: 256 }),
    ).toBe(false);
  });

  it("treats an overlong join link on a match page as no link", () => {
    expect(
      matchViewRequestSchema.parse({ matchId: "abcdefghijklm", joinSlug: "s".repeat(65) }),
    ).toEqual({ matchId: "abcdefghijklm", joinSlug: null });
    expect(
      matchViewRequestSchema.parse({ matchId: "abcdefghijklm", joinSlug: "slug" }).joinSlug,
    ).toBe("slug");
    expect(matchViewRequestSchema.safeParse({ matchId: "x", joinSlug: "slug" }).success).toBe(
      false,
    );
  });

  it("bounds page cursors", () => {
    expect(accepts(matchBrowseRequestSchema, { cursor: "c".repeat(256) })).toBe(true);
    expect(accepts(matchBrowseRequestSchema, { cursor: "c".repeat(257) })).toBe(false);
    expect(accepts(mapCatalogRequestSchema, { cursor: "c".repeat(257) })).toBe(false);
  });
});

describe("reasons players are shown", () => {
  it("are held to the same character rules as names", () => {
    const voided = (publicReason: string) =>
      accepts(matchVoidRequestSchema, {
        matchId: "abcdefghijklm",
        publicReason,
        reason: "a record of why",
      });
    expect(voided("Played against the rules")).toBe(true);
    expect(voided("Played \u202Eagainst")).toBe(false);
    expect(voided("x".repeat(201))).toBe(false);

    const ban = (extra: object) =>
      accepts(banUserRequestSchema, {
        userId: "user-1",
        publicReason: "Abusive lobby names",
        reason: "a record of why",
        ...extra,
      });
    expect(ban({})).toBe(true);
    expect(ban({ publicReason: "Abusive\u200B" })).toBe(false);
    expect(ban({ userId: "u".repeat(65) })).toBe(false);
    expect(ban({ expiresInSeconds: 10 * 365 * 24 * 60 * 60 })).toBe(true);
    expect(ban({ expiresInSeconds: 10 * 365 * 24 * 60 * 60 + 1 })).toBe(false);
  });
});

describe("a saved map", () => {
  const document = {
    map_format: 1,
    width: 5,
    height: 5,
    terrain: Array.from({ length: 25 }, () => 1),
    units: [],
    metadata: { name: "Two Rivers", author: "Player A", player_count: 2 },
  };

  it("takes a name under the same rules as a match name", () => {
    const save = (name: string) => accepts(mapSaveRequestSchema, { name, document });
    expect(save("Two Rivers")).toBe(true);
    expect(save("x".repeat(MAP_NAME_MAX + 1))).toBe(false);
    expect(save("Two \u202ERivers")).toBe(false);
    expect(
      accepts(mapSaveRequestSchema, {
        name: "Two Rivers",
        document,
        mapId: "abc123def456",
        expectedRevision: 1,
        expectedName: "x".repeat(257),
      }),
    ).toBe(false);
  });

  it("bounds the document's lists and strings", () => {
    const tile = { position: [0, 0], unit: "Infantry", faction: "OrangeStar", hp: 10 };
    expect(accepts(requestMapDocumentSchema, { ...document, units: [tile] })).toBe(true);
    expect(
      accepts(requestMapDocumentSchema, {
        ...document,
        units: Array.from({ length: 4097 }, () => tile),
      }),
    ).toBe(false);
    expect(
      accepts(requestMapDocumentSchema, {
        ...document,
        units: [{ ...tile, unit: "u".repeat(33) }],
      }),
    ).toBe(false);
    expect(
      accepts(requestMapDocumentSchema, {
        ...document,
        metadata: { ...document.metadata, name: "n".repeat(257) },
      }),
    ).toBe(false);
  });

  it("still reads a stored map and match setup that predate the bounds", () => {
    const stored = { ...document, metadata: { ...document.metadata, name: "n".repeat(300) } };
    expect(accepts(awbrnMapDocumentSchema, stored)).toBe(true);
    expect(
      accepts(matchSetupSchema, {
        matchId: "abcdefghijklm",
        mapId: "abc123def456",
        revision: 1,
        map: stored,
        players: [],
        fogEnabled: false,
        startingFunds: 1000,
        creatorUserId: "user-1",
        clock: defaultMatchClock,
      }),
    ).toBe(true);
    expect(accepts(mapSaveRequestSchema, { name: "Two Rivers", document: stored })).toBe(false);
  });
});

describe("the lobby limiter's keys", () => {
  it("counts a call against the caller, and the caller in a valid match", () => {
    expect(userAndMatchKeys("u1", { matchId: "abcdefghijklm" })).toEqual([
      "user:u1",
      "match:abcdefghijklm:user:u1",
    ]);
  });

  it("puts nothing from a malformed request into a key", () => {
    expect(userAndMatchKeys("u1", { matchId: "x".repeat(5000) })).toEqual(["user:u1"]);
    expect(userAndMatchKeys("u1", { matchId: 42 })).toEqual(["user:u1"]);
    expect(userAndMatchKeys("u1", null)).toEqual(["user:u1"]);
    expect(userAndMatchKeys("u1", "text")).toEqual(["user:u1"]);
  });
});

describe("an imported AWBW map's name", () => {
  it("is held to the rules an editor's map name meets", () => {
    expect(awbwMapName("Burnt out and too tired to dance", 1)).toBe(
      "Burnt out and too tired to dance",
    );
    expect(awbwMapName("Twin \u202EFords\u200B", 1)).toBe("Twin Fords");
    expect(awbwMapName("x".repeat(300), 1)).toBe("x".repeat(MAP_NAME_MAX));
    expect(awbwMapName("\u200B\u3164", 162795)).toBe("AWBW map #162795");
  });
});
