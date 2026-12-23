import { env } from "cloudflare:workers";
import { lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { session, verification } from "#/db/global.ts";

/**
 * better-auth deletes an expired session only when its cookie comes back, so
 * one a browser never sends again would keep its address and user agent forever.
 */
export async function deleteExpiredAuthRows(): Promise<void> {
  const now = new Date();
  const db = drizzle(env.DB, { schema: { session, verification } });
  await db.batch([
    db.delete(session).where(lt(session.expiresAt, now)),
    db.delete(verification).where(lt(verification.expiresAt, now)),
  ]);
}
