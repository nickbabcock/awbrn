import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "#/server.ts";
import { getAuth } from "./auth.server.ts";
import { deleteExpiredAuthRows } from "./expired_rows.server.ts";

const HOUR = 60 * 60 * 1000;

/** A user with one session and one verification token on each side of now. */
async function seed(now: Date): Promise<{ live: string[]; expired: string[] }> {
  const auth = await getAuth().$context;
  const user = await auth.internalAdapter.createUser(
    { email: `expiry-${crypto.randomUUID()}@example.com`, name: "Expiry" },
    { method: "test" },
  );
  const id = () => crypto.randomUUID();
  const [liveSession, expiredSession, liveToken, expiredToken] = [id(), id(), id(), id()];
  const seconds = (date: number) => Math.floor(date / 1000);
  const at = now.getTime();
  const insertSession = env.DB.prepare(
    "INSERT INTO session (id, expiresAt, token, updatedAt, ipAddress, userId) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertToken = env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expiresAt) VALUES (?, ?, ?, ?)",
  );
  await env.DB.batch([
    insertSession.bind(liveSession, seconds(at + HOUR), id(), seconds(at), "203.0.113.1", user.id),
    insertSession.bind(
      expiredSession,
      seconds(at - HOUR),
      id(),
      seconds(at),
      "203.0.113.2",
      user.id,
    ),
    insertToken.bind(liveToken, "live", "v", seconds(at + HOUR)),
    insertToken.bind(expiredToken, "expired", "v", seconds(at - HOUR)),
  ]);
  return { live: [liveSession, liveToken], expired: [expiredSession, expiredToken] };
}

async function remaining(ids: string[]): Promise<string[]> {
  const placeholders = ids.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT id FROM session WHERE id IN (${placeholders}) UNION ALL SELECT id FROM verification WHERE id IN (${placeholders})`,
  )
    .bind(...ids, ...ids)
    .all<{ id: string }>();
  return results.map((row) => row.id).sort();
}

describe("deleteExpiredAuthRows", () => {
  it("deletes expired sessions and verification tokens and keeps the rest", async () => {
    const now = new Date();
    const { live, expired } = await seed(now);

    const deleted = await deleteExpiredAuthRows(now);

    expect(deleted.sessions).toBeGreaterThanOrEqual(1);
    expect(deleted.verifications).toBeGreaterThanOrEqual(1);
    expect(await remaining([...live, ...expired])).toEqual([...live].sort());
  });

  it("runs on the worker's cron trigger", async () => {
    const { live, expired } = await seed(new Date());

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "23 4 * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(await remaining([...live, ...expired])).toEqual([...live].sort());
  });
});
