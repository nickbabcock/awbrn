import { env } from "cloudflare:workers";
import { seedDevAccounts } from "#/auth/dev_seed.server.ts";
import { attributeDevMaps, seedDevMaps } from "#/maps/dev_seed.server.ts";
import { seedDevRankedSeeks } from "#/matchmaking/dev_seed.server.ts";

let previewSeeded = false;

/**
 * Fill the catalog and the cast. A preview is filled once for each database,
 * not once for each isolate, which would undo what its testers change.
 */
export async function seedDevData(): Promise<void> {
  if (!import.meta.env.DEV) {
    previewSeeded ||= await holdsSeed();
    if (previewSeeded) return;
  }
  const [accounts] = await Promise.all([seedDevAccounts(), seedDevMaps()]);
  await attributeDevMaps(accounts);
  await seedDevRankedSeeks(accounts);
}

/** The last account and the ranked map, which are the last rows of the two seeds. */
async function holdsSeed(): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 FROM user, ranked_maps WHERE user.email = 'admin@awbrn.test' LIMIT 1",
  ).first();
  return row !== null;
}
