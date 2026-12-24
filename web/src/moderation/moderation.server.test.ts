/**
 * Who a staff member may act on, against a real database: only users of a
 * lower rank, read from the row and not from anything the caller sends.
 */

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import { renameSelf } from "#/auth/display_name.server.ts";
import { displayNameKey } from "#/auth/display_name.ts";
import { renameUser, requireMayGrant, requireOutranks } from "./moderation.server.ts";

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

async function insertUser(role: string | null, name?: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = seconds(new Date());
  await env.DB.prepare(
    "INSERT INTO user (id, name, email, emailVerified, role, createdAt, updatedAt, nameKey) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
  )
    .bind(id, name ?? "Player", `${id}@example.com`, role, now, now, displayNameKey(name ?? id))
    .run();
  return id;
}

/** The status `requireOutranks` answers with, or "allowed". */
async function answer(actorRole: string, actorId: string, targetId: string) {
  try {
    await requireOutranks(actorFromRole(actorId, actorRole), targetId);
    return "allowed";
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
}

describe("requireOutranks", () => {
  it("lets a moderator act on a player, including one with no role written", async () => {
    const moderator = await insertUser("moderator");
    expect(await answer("moderator", moderator, await insertUser("user"))).toBe("allowed");
    expect(await answer("moderator", moderator, await insertUser(null))).toBe("allowed");
  });

  it("keeps a moderator off moderators and admins", async () => {
    const moderator = await insertUser("moderator");
    expect(await answer("moderator", moderator, await insertUser("moderator"))).toBe(403);
    expect(await answer("moderator", moderator, await insertUser("admin"))).toBe(403);
    expect(await answer("moderator", moderator, await insertUser("user,moderator"))).toBe(403);
  });

  it("lets an admin act on a moderator but not on another admin", async () => {
    const admin = await insertUser("admin");
    expect(await answer("admin", admin, await insertUser("moderator"))).toBe("allowed");
    expect(await answer("admin", admin, await insertUser("admin"))).toBe(403);
  });

  it("keeps everyone off themselves", async () => {
    for (const role of ["user", "moderator", "admin"]) {
      const id = await insertUser(role);
      expect(await answer(role, id, id)).toBe(403);
    }
  });

  it("answers a user who is not there with not found", async () => {
    const admin = await insertUser("admin");
    expect(await answer("admin", admin, "nobody")).toBe(404);
  });
});

describe("requireMayGrant", () => {
  it("refuses a role above the actor's and allows one at or below it", () => {
    const refusedWith = (actorRole: string, role: string) => {
      try {
        requireMayGrant(actorFromRole("actor", actorRole), role);
        return "allowed";
      } catch (error) {
        if (error instanceof Response) return error.status;
        throw error;
      }
    };
    expect(refusedWith("admin", "admin")).toBe("allowed");
    expect(refusedWith("admin", "moderator")).toBe("allowed");
    expect(refusedWith("moderator", "admin")).toBe(403);
  });
});

/** The renames logged for a player, oldest first. */
async function renames(playerId: string): Promise<{ from: string; to: string }[]> {
  const { results } = await env.DB.prepare(
    "SELECT details FROM moderation_actions WHERE subjectId = ? AND action = 'user.rename' ORDER BY rowid",
  )
    .bind(playerId)
    .all<{ details: string }>();
  return results.map((row) => JSON.parse(row.details));
}

describe("renameUser", () => {
  const rename = async (userId: string, name: string) =>
    renameUser({
      actor: actorFromRole(await insertUser("moderator"), "moderator"),
      userId,
      name,
      reason: "Offensive name",
    });

  it("renames, records the old name, and has the player wait to rename themselves", async () => {
    const playerId = await insertUser("user", "Rude Name");

    expect(await rename(playerId, "Player 1")).toEqual({ ok: true, name: "Player 1" });

    const player = await env.DB.prepare("SELECT name, nameKey FROM user WHERE id = ?")
      .bind(playerId)
      .first();
    expect(player).toEqual({ name: "Player 1", nameKey: "P1AYER1" });
    expect(await renames(playerId)).toEqual([{ from: "Rude Name", to: "Player 1" }]);
    expect(await renameSelf(playerId, "Rude Name")).toMatchObject({
      error: { message: "A name can change once every 30 days" },
    });
  });

  it("refuses a name that is held, by them or by another, and logs nothing", async () => {
    await insertUser("user", "Held Name");
    const playerId = await insertUser("user", "Other Name");

    expect(await rename(playerId, "held.name")).toMatchObject({
      error: { message: "That name is taken, or too close to one that is" },
    });
    expect(await rename(playerId, "Other Name")).toMatchObject({
      error: { message: "They already have that name" },
    });
    expect(await renames(playerId)).toEqual([]);
  });

  it("keeps a moderator off other staff", async () => {
    await expect(rename(await insertUser("moderator"), "Not Allowed")).rejects.toMatchObject({
      status: 403,
    });
  });

  it("logs the name each of two renames sent at once replaced", async () => {
    const playerId = await insertUser("user", "Raced Name");
    await Promise.all(["Raced Second", "Raced Third"].map((name) => rename(playerId, name)));
    const [first, second] = await renames(playerId);
    expect(first?.from).toBe("Raced Name");
    expect(second?.from).toBe(first?.to);
  });
});
