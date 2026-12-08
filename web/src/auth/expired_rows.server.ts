import { env } from "cloudflare:workers";
import { lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { session, verification } from "#/db/global.ts";

/**
 * Delete the sessions and verification tokens that have expired.
 *
 * better-auth deletes an expired session only when its cookie is presented
 * again, so one a browser never sends back would keep its address and user
 * agent forever. The daily cron trigger runs this.
 */
export async function deleteExpiredAuthRows(
  now = new Date(),
): Promise<{ sessions: number; verifications: number }> {
  const db = drizzle(env.DB, { schema: { session, verification } });
  const [sessions, verifications] = await db.batch([
    db.delete(session).where(lt(session.expiresAt, now)),
    db.delete(verification).where(lt(verification.expiresAt, now)),
  ]);
  return { sessions: sessions.meta.changes, verifications: verifications.meta.changes };
}
