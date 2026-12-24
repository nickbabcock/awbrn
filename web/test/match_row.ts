import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { mapRevisions, maps, matches, matchParticipants, user } from "#/db/global.ts";
import type { MatchPhase, MatchSetup } from "#/matches/schemas.ts";

/** The match's row in the global database, with the players and map it names. */
export async function insertMatchRow(
  setup: MatchSetup,
  phase: MatchPhase = "active",
): Promise<void> {
  const db = drizzle(env.DB);
  const now = new Date();
  await db.batch([
    db
      .insert(user)
      .values(
        [...new Set(setup.players.flatMap((player) => player.userId ?? []))].map((id) => ({
          id,
          name: id,
          nameKey: id,
          email: `${id}@example.com`,
          emailVerified: true,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing(),
    db
      .insert(maps)
      .values({ id: setup.mapId, name: "Map", author: "test", currentRevision: 1, updatedAt: now })
      .onConflictDoNothing(),
    db
      .insert(mapRevisions)
      .values({
        mapId: setup.mapId,
        revision: setup.revision,
        contentHash: setup.mapId,
        width: setup.map.width,
        height: setup.map.height,
        playerCount: setup.players.length,
        propertySignature: "p",
        unitSignature: "u",
      })
      .onConflictDoNothing(),
    db.insert(matches).values({
      id: setup.matchId,
      name: "Match",
      phase,
      creatorUserId: setup.creatorUserId,
      mapId: setup.mapId,
      mapRevision: setup.revision,
      maxPlayers: setup.players.length,
      isPrivate: false,
      pool: setup.pool ?? null,
      season: setup.season ?? null,
      settings: {
        fogEnabled: false,
        startingFunds: 0,
        hotseatEnabled: false,
        bannedCoIds: [],
        clock: setup.clock,
      },
      updatedAt: now,
      ...(phase === "active" ? { startedAt: now, activeSlotIndex: 0, turnDeadlineAt: now } : {}),
    }),
    // One statement a seat, as D1 binds at most 100 values to each.
    ...setup.players.map(({ userId, aiProfileId, factionId }, slotIndex) =>
      db.insert(matchParticipants).values({
        matchId: setup.matchId,
        userId,
        aiProfileId: aiProfileId ?? null,
        slotIndex,
        factionId,
        ready: true,
        joinedAt: now,
        updatedAt: now,
      }),
    ),
  ]);
}
