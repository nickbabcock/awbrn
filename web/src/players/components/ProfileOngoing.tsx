import * as stylex from "@stylexjs/stylex";
import { Bout, boutGrid } from "#/play/Bout.tsx";
import { isClockLow, timeLeftFigure, timeLeftLabel } from "#/play/terms.ts";
import { HIDDEN_ARMY, seatArmy } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { TimeLeft } from "#/ui/TimeLeft.tsx";
import type { ProfileOngoingMatch } from "../schemas.ts";
import { useListNow } from "#/utils/usePageNow.ts";

/** The player's games in progress. Only a leading pairing's key is filled. */
export function ProfileOngoing({ matches }: { matches: readonly ProfileOngoingMatch[] }) {
  // The clocks run against the moment, not the moment the page loaded.
  const now = useListNow(matches.map((match) => match.deadlineAt));

  return (
    <section aria-label="Ongoing" {...stylex.props(boutGrid.grid)}>
      {matches.map((match, index) => {
        const armies = match.opponents.map((seat) =>
          seat.isHidden ? HIDDEN_ARMY : seatArmy(seat),
        );
        const opponent = match.opponents[0];
        const title = match.pool === null ? match.name : `Ranked, ${match.mapName}`;
        // The player holds every seat of some hotseat games.
        const name = !opponent ? title : opponent.isHidden ? "Ranked match" : opponent.userName;
        const remaining = match.deadlineAt === null ? null : match.deadlineAt - now;
        const isPrimary = index === 0 && match.isOwedPairing;
        return (
          <Bout
            action={
              <RouterButton
                label={match.isOwedPairing ? "Pick commander" : match.isOwed ? "Play turn" : "Open"}
                params={{ matchId: match.matchId }}
                to="/matches/$matchId"
                variant={isPrimary ? "primary" : "secondary"}
                xstyle={isPrimary ? null : quietKey.outline}
              />
            }
            army={armies[0] ?? null}
            clock={
              remaining === null ? null : (
                <TimeLeft
                  label={timeLeftLabel(remaining)}
                  note={match.isOwedPairing && remaining > 0 ? "to confirm" : undefined}
                  size="tile"
                  tone={
                    !match.isOwed
                      ? "theirs"
                      : match.isOwedPairing || !isClockLow(remaining, match.clock)
                        ? "default"
                        : "urgent"
                  }
                  value={timeLeftFigure(remaining)}
                />
              )
            }
            key={match.matchId}
            map={match}
            name={name}
            note={opponent ? title : null}
            others={armies.slice(1)}
          />
        );
      })}
    </section>
  );
}
