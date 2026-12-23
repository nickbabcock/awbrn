import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import { getAuth } from "#/auth/auth.server.ts";
import type { RoleName } from "#/auth/access.ts";
import { mapRevisions, maps, matches, moderationActions, user } from "#/db/global.ts";
import { readMatchPage } from "#/matches/matches.server.ts";
import type { MatchSettings } from "#/matches/schemas.ts";
import { callServerFn, type ServerFnHandler } from "../../test/server_fn.ts";
import { readMatchPlayers } from "./console_reads.server.ts";

const db = drizzle(env.DB);
const NOW = new Date("2026-06-01T00:00:00Z");
const MAP_ID = "voidmap00001";
const reasons = { publicReason: "Unfair start", reason: "both sides agreed" };

let voidMatch: ServerFnHandler;
let player: { id: string; cookie: string };
let moderator: { id: string; cookie: string };

async function signUp(name: string, role: RoleName) {
  const response = await getAuth().api.signUpEmail({
    body: { email: `void-${role}@example.com`, password: "correct-horse-battery", name },
    asResponse: true,
  });
  const { id } = ((await response.json()) as { user: { id: string } }).user;
  await db.update(user).set({ role }).where(eq(user.id, id));
  const cookie = response.headers.getSetCookie().map((header) => header.split(";")[0]);
  return { id, cookie: cookie.join("; ") };
}

async function seedMatch(id: string): Promise<string> {
  await db.insert(matches).values({
    id,
    name: "Broken match",
    phase: "completed",
    creatorUserId: player.id,
    mapId: MAP_ID,
    mapRevision: 1,
    maxPlayers: 2,
    isPrivate: false,
    // The match's own page can't be read with these.
    settings: {} as MatchSettings,
    updatedAt: NOW,
    startedAt: NOW,
    completedAt: NOW,
  });
  return id;
}

const readVoid = async (matchId: string) =>
  (await readMatchPlayers(actorFromRole(moderator.id, "moderator"), matchId))?.void;

const logOf = (matchId: string) =>
  db
    .select({
      action: moderationActions.action,
      actorUserId: moderationActions.actorUserId,
      reason: moderationActions.reason,
    })
    .from(moderationActions)
    .where(eq(moderationActions.subjectId, matchId));

// The first import compiles all the module reaches, which can take seconds.
beforeAll(async () => {
  // @ts-expect-error a module only the Start compiler can resolve
  const split = await import("../matches/matches.functions.ts?tss-serverfn-split");
  voidMatch = split.voidMatchFn_createServerFn_handler;
  player = await signUp("Match Host", "user");
  moderator = await signUp("Referee", "moderator");
  await db.insert(maps).values({
    id: MAP_ID,
    name: "Void Valley",
    author: "Map maker",
    currentRevision: 1,
    updatedAt: NOW,
  });
  await db.insert(mapRevisions).values({
    mapId: MAP_ID,
    revision: 1,
    contentHash: "hash-void",
    width: 10,
    height: 10,
    playerCount: 2,
    propertySignature: "",
    unitSignature: "",
  });
}, 60_000);

describe("voiding a match from the console", () => {
  it("is refused to a player, even in their own match, and changes nothing", async () => {
    const matchId = await seedMatch("voidrefused01");

    const { error } = await callServerFn(voidMatch, player.cookie, { matchId, ...reasons });

    expect((error as Response).status).toBe(403);
    expect(await readVoid(matchId)).toBeNull();
    expect(await logOf(matchId)).toEqual([]);
  });

  it("voids a match whose own page can't be read, logs why, and shows it in the console", async () => {
    const matchId = await seedMatch("voidbroken001");
    await expect(readMatchPage(matchId, player.id, null, null)).rejects.toThrow();

    const { error } = await callServerFn(voidMatch, moderator.cookie, { matchId, ...reasons });

    expect(error).toBeUndefined();
    expect(await readVoid(matchId)).toEqual({
      publicReason: reasons.publicReason,
      voidedAt: expect.any(String),
    });
    expect(await logOf(matchId)).toEqual([
      { action: "match.void", actorUserId: moderator.id, reason: reasons.reason },
    ]);
  });
});
