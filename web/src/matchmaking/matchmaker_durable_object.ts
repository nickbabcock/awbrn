import { DurableObject } from "cloudflare:workers";
import type { RankedPool } from "#/matches/schemas.ts";
import {
  activeSeasonNumber,
  expirePendingPairings,
  nextPairingDeadline,
  nextRematch,
  nextSeekWidening,
  runMatchmakingPass,
} from "./matchmaking.server.ts";

const IDENTITY_KEY = "pool";
const MAX_PASSES_PER_INVOCATION = 10;

/**
 * Pairs one pool's seekers, on the map list of whichever season is under way.
 *
 * One object for each pool runs one pass at a time, so no two passes race for
 * the same seekers.
 */
export class MatchmakerDurableObject extends DurableObject<CloudflareBindings> {
  private tail: Promise<void> = Promise.resolve();

  async kick(pool: RankedPool): Promise<number> {
    return this.serialized(async () => {
      await this.ctx.storage.put(IDENTITY_KEY, pool);
      return this.wake(pool);
    });
  }

  async alarm(): Promise<void> {
    await this.serialized(async () => {
      const pool = await this.ctx.storage.get<RankedPool>(IDENTITY_KEY);
      if (!pool) return;
      try {
        await this.wake(pool);
      } catch (error) {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
        throw error;
      }
    });
  }

  private async wake(pool: RankedPool): Promise<number> {
    await expirePendingPairings(this.env.DB);
    const season = await activeSeasonNumber();
    const created = season === null ? 0 : await this.drain(pool, season);
    await this.scheduleNextAlarm(pool);
    return created;
  }

  private async scheduleNextAlarm(pool: RankedPool): Promise<void> {
    const [deadline, widening, rematch] = await Promise.all([
      nextPairingDeadline(this.env.DB, pool),
      nextSeekWidening(this.env.DB, pool),
      nextRematch(this.env.DB, pool),
    ]);
    const next = [deadline, widening, rematch]
      .filter((value): value is number => value !== null)
      .sort((left, right) => left - right)[0];
    if (next === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now(), next));
  }

  private async drain(pool: RankedPool, season: number): Promise<number> {
    let total = 0;
    for (let pass = 0; pass < MAX_PASSES_PER_INVOCATION; pass += 1) {
      const created = await runMatchmakingPass(this.env.DB, pool, season);
      total += created;
      if (created === 0) break;
    }
    return total;
  }

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
