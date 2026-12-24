import { and, eq, isNull, lte, ne, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:workers";
import { user } from "#/db/global.ts";
import { DISPLAY_NAME_COOLDOWN_MS, displayNameKey, displayNameSchema } from "./display_name.ts";

const db = drizzle(env.DB, { schema: { user } });

export type DisplayNameClaim =
  | { ok: true; name: string; nameKey: string }
  | { ok: false; error: { message: string } };

export const NAME_TAKEN = {
  ok: false,
  error: { message: "That name is taken, or too close to one that is" },
} as const satisfies DisplayNameClaim;

/**
 * Check a name for `userId`, or for a new account when it is null. The unique
 * index on `nameKey` decides a race between two claims.
 */
export async function claimDisplayName(
  raw: string,
  userId: string | null,
): Promise<DisplayNameClaim> {
  const parsed = displayNameSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: { message: parsed.error.issues[0]?.message ?? "Invalid name" } };
  }

  const name = parsed.data;
  const nameKey = displayNameKey(name);
  const taken = await db
    .select({ id: user.id })
    .from(user)
    .where(
      userId === null
        ? eq(user.nameKey, nameKey)
        : and(eq(user.nameKey, nameKey), ne(user.id, userId)),
    )
    .get();

  return taken ? NAME_TAKEN : { ok: true, name, nameKey };
}

/**
 * Rename a player at their own request. The wait is checked in the write, so
 * of two renames sent at once only one lands.
 */
export async function renameSelf(
  userId: string,
  raw: string,
  now: Date = new Date(),
): Promise<DisplayNameClaim> {
  const claim = await claimDisplayName(raw, userId);
  if (!claim.ok) return claim;

  const current = await db.select({ name: user.name }).from(user).where(eq(user.id, userId)).get();
  if (current?.name === claim.name) return claim;

  const lastAllowed = new Date(now.getTime() - DISPLAY_NAME_COOLDOWN_MS);
  try {
    const renamed = await db
      .update(user)
      .set({ name: claim.name, nameKey: claim.nameKey, nameChangedAt: now, updatedAt: now })
      .where(
        and(
          eq(user.id, userId),
          or(isNull(user.nameChangedAt), lte(user.nameChangedAt, lastAllowed)),
        ),
      )
      .returning({ id: user.id })
      .get();
    if (!renamed) return { ok: false, error: { message: "A name can change once every 30 days" } };
  } catch (error) {
    if (isDuplicateName(error)) return NAME_TAKEN;
    throw error;
  }
  return claim;
}

export function isDuplicateName(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Drizzle wraps D1's error in its own.
  return (
    /UNIQUE constraint failed: user\.nameKey/i.test(error.message) || isDuplicateName(error.cause)
  );
}
