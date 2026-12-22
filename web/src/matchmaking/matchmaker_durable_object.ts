import { DurableObject } from "cloudflare:workers";
import type { RankedPool } from "#/matches/schemas.ts";
import { getMatchmakerStub } from "./matchmaker_service.ts";
import {
  activeSeasonNumber,
  expirePendingPairings,
  nextPairingDeadline,
  nextRematch,
  nextSeekWidening,
  runMatchmakingPass,
} from "./matchmaking.server.ts";

interface MatchmakerIdentity {
  pool: RankedPool;
  season: number;
}

/**
 * What a wake did: the pairings it made, or, for a matchmaker whose season
 * is not the one under way, the season that is (null between seasons).
 */
type Wake = { kind: "paired"; created: number } | { kind: "retired"; current: number | null };

const MAX_PASSES_PER_INVOCATION = 10;

/**
 * Pairs one pool's seekers for one season.
 *
 * Only the matchmaker of the season under way pairs. One for a season that
 * has ended is still woken: a match from that season ends, or a player
 * declines one, and the wake carries the match's own season. Such a
 * matchmaker pairs nobody and passes the wake on to the current season's.
 * Two matchmakers pairing the same pool at once would race each other for
 * the same seekers, and the ended season's would make matches on its old map
 * list. It keeps an alarm only for its own season's confirmation windows, so
 * those still expire, and lets every other reason to wake go.
 */
export class MatchmakerDurableObject extends DurableObject<CloudflareBindings> {
  private tail: Promise<void> = Promise.resolve();

  async kick(pool: RankedPool, season: number): Promise<number> {
    const wake = await this.serialized(async () => {
      await this.ctx.storage.put<MatchmakerIdentity>("identity", { pool, season });
      return this.wake(pool, season);
    });
    if (wake.kind === "paired") return wake.created;
    return this.forward(pool, wake.current);
  }

  async alarm(): Promise<void> {
    const forward = await this.serialized(async () => {
      const identity = await this.ctx.storage.get<MatchmakerIdentity>("identity");
      if (!identity) return null;
      try {
        await expirePendingPairings(this.env.DB);
        const wake = await this.wake(identity.pool, identity.season);
        return wake.kind === "retired" ? { pool: identity.pool, current: wake.current } : null;
      } catch (error) {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
        throw error;
      }
    });
    // Expiring a window frees both seekers, so the season under way hears of
    // it. This is outside the section above, which sets the 60-second retry,
    // so that no matchmaker holds its lock while it waits on another. A
    // forward that fails throws out of the alarm, and the platform runs the
    // alarm again; everything in it is safe to repeat.
    if (forward) {
      try {
        await this.forward(forward.pool, forward.current);
      } catch (error) {
        console.error("Failed to pass a wake to the current season's matchmaker:", error);
        throw error;
      }
    }
  }

  private async wake(pool: RankedPool, season: number): Promise<Wake> {
    const current = await activeSeasonNumber();
    if (current !== season) {
      await this.scheduleNextAlarm(pool, season, false);
      return { kind: "retired", current };
    }
    const created = await this.drain(pool, season);
    await this.scheduleNextAlarm(pool, season, true);
    return { kind: "paired", created };
  }

  /**
   * Pass a wake to the current season's matchmaker. This runs outside the
   * serialized section, so two matchmakers never wait on each other.
   */
  private async forward(pool: RankedPool, current: number | null): Promise<number> {
    if (current === null) return 0;
    return getMatchmakerStub(this.env.MATCHMAKERS, current, pool).kick(pool, current);
  }

  /**
   * Set the alarm for the earliest reason to wake. Seeks that widen and
   * cooldowns that end belong to the pool rather than to a season, so only
   * the current season's matchmaker wakes for them.
   */
  private async scheduleNextAlarm(
    pool: RankedPool,
    season: number,
    pairing: boolean,
  ): Promise<void> {
    const [deadline, widening, rematch] = await Promise.all([
      nextPairingDeadline(this.env.DB, pool, season),
      pairing ? nextSeekWidening(this.env.DB, pool) : null,
      pairing ? nextRematch(this.env.DB, pool) : null,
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
