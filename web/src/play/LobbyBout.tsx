import { HStack, VStack } from "@astryxdesign/core/Stack";
import { useQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { CoFace } from "#/components/CoFace.tsx";
import { getFactionById } from "#/factions.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { matchDetailQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchBrowseSeat, MatchBrowseSummary } from "#/matches/schemas.ts";
import { sidesOf, slotsOn } from "#/matches/teams.ts";
import { Bout } from "#/play/Bout.tsx";
import { SeatFace } from "#/play/Opponents.tsx";
import { isSeatedIn } from "#/play/prefetch_rows.ts";
import { clockTerms } from "#/play/terms.ts";
import { seatArmy } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { Terms } from "#/ui/Terms.tsx";

/** An open lobby as a tile. */
export function LobbyBout({
  isAboveFold = false,
  lobby,
  viewerId,
}: {
  isAboveFold?: boolean;
  lobby: MatchBrowseSummary;
  viewerId: string | null;
}) {
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(lobby.mapId, lobby.mapRevision));
  const isMine = isSeatedIn(lobby, viewerId);
  // The list carries the seats; the lobby seals every commander but the
  // viewer's own, which only their match record holds.
  const { data: detail } = useQuery({
    ...matchDetailQueryOptions(lobby.matchId, null),
    enabled: isMine,
  });
  const ownCoId = detail?.participants.find((seat) => seat.userId === viewerId)?.coId ?? null;
  const coIdOf = (seat: MatchBrowseSeat) =>
    viewerId !== null && seat.userId === viewerId ? ownCoId : null;
  const own = lobby.seats.find((seat) => viewerId !== null && seat.userId === viewerId);
  const note = [
    lobby.name === map?.name ? null : map?.name,
    lobby.settings.hotseatEnabled ? "hotseat" : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <Bout
      action={
        <RouterButton
          label={isMine ? "Go to lobby" : "Join"}
          params={{ matchId: lobby.matchId }}
          to="/matches/$matchId"
          variant="secondary"
          xstyle={quietKey.outline}
        />
      }
      // Nobody else's commander is known yet, so the map has the tile.
      army={own && ownCoId !== null ? seatArmy({ coId: ownCoId, factionId: own.factionId }) : null}
      clock={
        <VStack as="span" gap={2}>
          <LobbySeats coIdOf={coIdOf} lobby={lobby} />
          <Terms
            clock={clockTerms(lobby.settings.clock)}
            funds={lobby.settings.startingFunds}
            hasFog={lobby.settings.fogEnabled}
          />
        </VStack>
      }
      isAboveFold={isAboveFold}
      isArmyNamed={false}
      map={lobby}
      name={lobby.name}
      note={note || null}
    />
  );
}

/** Every seat of a lobby, the open ones outlined, with a `v` between sides. */
function LobbySeats({
  coIdOf,
  lobby,
}: {
  coIdOf: (seat: MatchBrowseSeat) => number | null;
  lobby: MatchBrowseSummary;
}) {
  const teams = lobby.settings.teams ?? [];
  const every = Array.from({ length: lobby.maxPlayers }, (_, slotIndex) => slotIndex);
  const sides = teams.length > 0 ? sidesOf(teams).map((team) => slotsOn(teams, team)) : [every];
  const bySlot = new Map(lobby.seats.map((seat) => [seat.slotIndex, seat]));
  const names = lobby.seats.map((seat) => seat.userName).join(", ");
  return (
    <HStack
      as="span"
      align="center"
      aria-label={`${lobby.participantCount} of ${lobby.maxPlayers} seats taken: ${names}`}
      gap={1}
      role="img"
      wrap="wrap"
    >
      {sides.map((slots, index) => (
        <HStack align="center" as="span" gap={1} key={slots[0] ?? index}>
          {index > 0 ? <b {...stylex.props(styles.versus)}>v</b> : null}
          {slots.map((slotIndex) => {
            const seat = bySlot.get(slotIndex);
            return seat ? (
              <SeatFace
                coId={coIdOf(seat)}
                factionCode={getFactionById(seat.factionId)?.code ?? null}
                isDecorative
                isFullColor
                key={slotIndex}
              />
            ) : (
              <CoFace isDecorative isOpenSeat key={slotIndex} />
            );
          })}
        </HStack>
      ))}
    </HStack>
  );
}

const styles = stylex.create({
  versus: {
    fontSize: "14px",
  },
});
