import { describe, expect, it } from "vitest";
import { userAndMatchKeys } from "#/auth/rate_limit.middleware.ts";
import { coRoster } from "#/co_roster.ts";
import { awbrnMapDocumentSchema } from "#/maps/map_document.ts";
import { awbwMapName, mapAuthorLine } from "#/maps/maps.server.ts";
import { MAP_NAME_MAX, mapCatalogRequestSchema, mapSaveRequestSchema } from "#/maps/schemas.ts";
import { banUserRequestSchema } from "#/moderation/moderation.functions.ts";
import {
  defaultMatchClock,
  MATCH_NAME_MAX,
  matchBrowseRequestSchema,
  matchCreateRequestSchema,
  matchMutationRequestSchema,
  matchViewRequestSchema,
  matchVoidRequestSchema,
  MAX_MATCH_SEATS,
  MAX_STARTING_FUNDS,
} from "./schemas.ts";

const MATCH_ID = "abcdefghijklm";
const TEN_YEARS_SECONDS = 10 * 365 * 24 * 60 * 60;

const list = <T>(length: number, item: T) => Array.from({ length }, () => item);

const create = (extra: object) => ({
  name: "Riverside Duel",
  map: { mapId: "abc123def456", revision: 1 },
  isPrivate: false,
  settings: { fogEnabled: false, startingFunds: 1000, clock: defaultMatchClock },
  ...extra,
});

const settings = (extra: object) =>
  create({
    settings: { fogEnabled: false, startingFunds: 1000, clock: defaultMatchClock, ...extra },
  });

const aiSeats = (...slots: number[]) =>
  create({ aiSeats: slots.map((slotIndex) => ({ slotIndex, profileId: "ai-easy-v2" })) });

const join = (extra: object) => ({ action: "join", slotIndex: 0, factionId: 1, ...extra });

const seatBans = (coIds: number[]) => ({ action: "setSeatBans", slotIndex: 1, coIds });

const voided = (publicReason: string) => ({
  matchId: MATCH_ID,
  publicReason,
  reason: "a record of why",
});

const ban = (extra: object) => ({
  userId: "user-1",
  publicReason: "Abusive lobby names",
  reason: "a record of why",
  ...extra,
});

const unit = { position: [0, 0], unit: "Infantry", faction: "OrangeStar", hp: 10 };

const board = (extra: object) => ({
  map_format: 1,
  width: 5,
  height: 5,
  terrain: list(25, 1),
  units: [],
  metadata: { name: "Two Rivers", author: "Player A", player_count: 2 },
  ...extra,
});

const save = (extra: object) => ({ name: "Two Rivers", document: board({}), ...extra });

const overwrite = (expectedName: string) =>
  save({ mapId: "abc123def456", expectedRevision: 1, expectedName });

const allButOneCo = coRoster.slice(1).map((co) => co.awbwId);

describe("what a request may carry", () => {
  it.each([
    ["a match name", matchCreateRequestSchema, create({ name: "x".repeat(MATCH_NAME_MAX) })],
    ["no funds", matchCreateRequestSchema, settings({ startingFunds: 0 })],
    ["the most funds", matchCreateRequestSchema, settings({ startingFunds: MAX_STARTING_FUNDS })],
    ["AI seats", matchCreateRequestSchema, aiSeats(0, 1)],
    ["a ban of every CO but one", matchCreateRequestSchema, settings({ bannedCoIds: allButOneCo })],
    ["a seat's ban of every CO but one", matchMutationRequestSchema, seatBans(allButOneCo)],
    ["a join link", matchMutationRequestSchema, join({ joinSlug: "s".repeat(64) })],
    ["a cursor", matchBrowseRequestSchema, { cursor: "c".repeat(256) }],
    ["a public reason", matchVoidRequestSchema, voided("Played against the rules")],
    ["the longest ban", banUserRequestSchema, ban({ expiresInSeconds: TEN_YEARS_SECONDS })],
    ["a map", mapSaveRequestSchema, overwrite("Two Rivers")],
    ["a map's units", awbrnMapDocumentSchema, board({ units: [unit] })],
  ])("takes %s", (_, schema, request) => {
    expect(schema.safeParse(request).error).toBeUndefined();
  });

  it.each([
    ["a long match name", matchCreateRequestSchema, create({ name: "x".repeat(81) })],
    ["a match name with an override", matchCreateRequestSchema, create({ name: "Du \u202Ele" })],
    ["funds over the limit", matchCreateRequestSchema, settings({ startingFunds: 1_000_001 })],
    ["negative funds", matchCreateRequestSchema, settings({ startingFunds: -1 })],
    ["too many AI seats", matchCreateRequestSchema, aiSeats(...Array(MAX_MATCH_SEATS + 1).keys())],
    ["an AI seat past the last", matchCreateRequestSchema, aiSeats(MAX_MATCH_SEATS)],
    ["a long CO ban list", matchCreateRequestSchema, settings({ bannedCoIds: list(65, 1) })],
    [
      "bans for too many seats",
      matchCreateRequestSchema,
      settings({ seatBannedCoIds: list(MAX_MATCH_SEATS + 1, []) }),
    ],
    [
      "a long seat ban list",
      matchCreateRequestSchema,
      settings({ seatBannedCoIds: [list(65, 1)] }),
    ],
    [
      "teams for too many seats",
      matchCreateRequestSchema,
      settings({ teams: list(MAX_MATCH_SEATS + 1, 1) }),
    ],
    [
      "unit bans for too many seats",
      matchCreateRequestSchema,
      settings({ seatUnitBans: list(MAX_MATCH_SEATS + 1, []) }),
    ],
    [
      "a long unit ban list",
      matchCreateRequestSchema,
      settings({ unitBans: list(65, "Infantry") }),
    ],
    ["a seat past the last", matchMutationRequestSchema, join({ slotIndex: MAX_MATCH_SEATS })],
    ["army 0", matchMutationRequestSchema, join({ factionId: 0 })],
    ["an army id past a byte", matchMutationRequestSchema, join({ factionId: 256 })],
    ["a long join link", matchMutationRequestSchema, join({ joinSlug: "s".repeat(65) })],
    ["a long lobby ban list", matchMutationRequestSchema, seatBans(list(65, 1))],
    ["a long match cursor", matchBrowseRequestSchema, { cursor: "c".repeat(257) }],
    ["a long map cursor", mapCatalogRequestSchema, { cursor: "c".repeat(257) }],
    ["a long void reason", matchVoidRequestSchema, voided("x".repeat(201))],
    ["a void reason with an override", matchVoidRequestSchema, voided("Played \u202Eagainst")],
    [
      "a ban reason with a hidden space",
      banUserRequestSchema,
      ban({ publicReason: "Abuse\u200B" }),
    ],
    ["a ban of a long id", banUserRequestSchema, ban({ userId: "u".repeat(65) })],
    [
      "a ban past ten years",
      banUserRequestSchema,
      ban({ expiresInSeconds: TEN_YEARS_SECONDS + 1 }),
    ],
    ["a long map name", mapSaveRequestSchema, save({ name: "x".repeat(81) })],
    ["a map name with an override", mapSaveRequestSchema, save({ name: "Two \u202ERivers" })],
    ["a long expected map name", mapSaveRequestSchema, overwrite("x".repeat(81))],
    ["more units than tiles", awbrnMapDocumentSchema, board({ units: list(64 * 64 + 1, unit) })],
    [
      "a long unit code",
      awbrnMapDocumentSchema,
      board({ units: [{ ...unit, unit: "u".repeat(33) }] }),
    ],
    [
      "a long name in a map",
      awbrnMapDocumentSchema,
      board({ metadata: { name: "n".repeat(257), author: "Player A", player_count: 2 } }),
    ],
  ])("refuses %s", (_, schema, request) => {
    expect(schema.safeParse(request).success).toBe(false);
  });

  it("keeps a match name in its stored form", () => {
    expect(matchCreateRequestSchema.parse(create({ name: "  Two   Rivers " })).name).toBe(
      "Two Rivers",
    );
  });

  it("ignores an overlong join link on a match page, rather than failing the page", () => {
    const joinSlug = (slug: string) =>
      matchViewRequestSchema.parse({ matchId: MATCH_ID, joinSlug: slug }).joinSlug;
    expect(joinSlug("slug")).toBe("slug");
    expect(joinSlug("s".repeat(65))).toBeNull();
  });
});

describe("the lobby limiter's keys", () => {
  it("name the caller, and the match only when its id is valid", () => {
    expect(userAndMatchKeys("u1", { matchId: MATCH_ID })).toEqual([
      "user:u1",
      `match:${MATCH_ID}:user:u1`,
    ]);
    for (const data of [{ matchId: "x".repeat(5000) }, { matchId: 42 }, null, "text"]) {
      expect(userAndMatchKeys("u1", data)).toEqual(["user:u1"]);
    }
  });
});

describe("an imported map's credits", () => {
  it.each([
    ["Twin \u202EFords\u200B", "Twin Fords"],
    ["x".repeat(300), "x".repeat(MAP_NAME_MAX)],
    ["\u200B\u3164", "AWBW map #162795"],
    // Readable to no one, though every character shows.
    ["!!! ???", "AWBW map #162795"],
  ])("lists %j as %j", (name, listed) => {
    expect(awbwMapName(name, 162795)).toBe(listed);
  });

  it("never leave the author empty", () => {
    expect(mapAuthorLine("\u200B")).toBe("Unknown");
  });
});
