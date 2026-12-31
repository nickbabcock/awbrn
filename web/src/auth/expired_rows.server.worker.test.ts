import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "#/server.ts";
import { getAuth } from "./auth.server.ts";

it("deletes expired sessions and verification tokens on the cron trigger, and keeps the rest", async () => {
  const auth = await getAuth().$context;
  const account = crypto.randomUUID();
  const user = await auth.internalAdapter.createUser(
    { email: `expiry-${account}@example.com`, name: `Expiry ${account.slice(0, 8)}` },
    { method: "test" },
  );
  const now = Math.floor(Date.now() / 1000);
  const session = env.DB.prepare(
    "INSERT INTO session (id, token, expiresAt, updatedAt, userId) VALUES (?1, ?1, ?2, ?3, ?4)",
  );
  const token = env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expiresAt) VALUES (?1, ?1, 'v', ?2)",
  );
  await env.DB.batch([
    session.bind("live-session", now + 3600, now, user.id),
    session.bind("expired-session", now - 3600, now, user.id),
    token.bind("live-token", now + 3600),
    token.bind("expired-token", now - 3600),
  ]);

  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController(), env, ctx);
  await waitOnExecutionContext(ctx);

  const { results } = await env.DB.prepare(
    "SELECT id FROM session UNION ALL SELECT id FROM verification ORDER BY id",
  ).all();
  expect(results).toEqual([{ id: "live-session" }, { id: "live-token" }]);
});
