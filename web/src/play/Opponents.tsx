import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { colorVars, textSizeVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import * as stylex from "@stylexjs/stylex";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getFactionById } from "#/factions.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { figureStyles } from "#/ui/Figure.tsx";

/** One army across the table from the viewer. */
export interface OpponentSeat {
  slotIndex: number;
  factionId: number;
  coId: number | null;
  userName: string;
  /** Set where the name may open the player's profile; a seat the server plays has none. */
  userId?: string | null;
  /** A ranked pairing withholds the other player until both are ready. */
  isHidden?: boolean;
}

/** How many faces a crowded table shows before the rest become a count. */
export const STACKED_FACES = 4;

/**
 * Who the viewer faces, by face: one opponent reads as crest, face and
 * name; a crowded table lines the faces up and counts the rest (`+3`).
 */
export function Opponents({ seats }: { seats: readonly OpponentSeat[] }) {
  if (seats.length === 0) return null;

  if (seats.length === 1) {
    const seat = seats[0]!;
    const faction = getFactionById(seat.factionId);
    return (
      <HStack as="span" xstyle={styles.vs}>
        {faction ? <FactionLogo factionCode={faction.code} isLabelHidden size={14} /> : null}
        {seat.isHidden ? (
          // The game's "no CO" portrait: an opponent not revealed yet, not a
          // seat still choosing.
          <CoFace isDecorative />
        ) : (
          <SeatFace coId={seat.coId} factionCode={faction?.code ?? null} />
        )}
        {seat.isHidden ? (
          <VisuallyHidden>Opponent not revealed yet</VisuallyHidden>
        ) : seat.userId ? (
          <PlayerLink userId={seat.userId}>
            <Text color="inherit" display="block" type="inherit" xstyle={styles.name}>
              {seat.userName}
            </Text>
          </PlayerLink>
        ) : (
          <Text color="inherit" type="inherit" xstyle={styles.name}>
            {seat.userName}
          </Text>
        )}
      </HStack>
    );
  }

  const shown = seats.slice(0, STACKED_FACES);
  const rest = seats.length - shown.length;
  return (
    <HStack
      as="span"
      aria-label={`Against ${seats.map((seat) => seat.userName).join(", ")}`}
      role="img"
      xstyle={styles.vs}
    >
      <HStack as="span" xstyle={styles.stack}>
        {shown.map((seat) => {
          const faction = getFactionById(seat.factionId);
          return (
            <SeatFace
              coId={seat.coId}
              factionCode={faction?.code ?? null}
              isDecorative
              key={seat.slotIndex}
              xstyle={styles.stacked}
            />
          );
        })}
      </HStack>
      {rest > 0 ? (
        <Text
          color="inherit"
          type="inherit"
          aria-hidden="true"
          xstyle={[figureStyles.figure, styles.more]}
        >
          +{rest}
        </Text>
      ) : null}
    </HStack>
  );
}

/**
 * A seat's commander by face. One not chosen, or sealed until the match
 * starts, is its army's crest.
 */
export function SeatFace({
  coId,
  factionCode,
  isDecorative = false,
  isYours = false,
  label,
  xstyle,
}: {
  coId: number | null;
  factionCode: string | null;
  isDecorative?: boolean;
  /** The viewer's own seat, whose commander comes later: the crest on the army's full color. */
  isYours?: boolean;
  /** Names a seat with no commander; a chosen commander names itself. */
  label?: string;
  xstyle?: stylex.StyleXStyles;
}) {
  const co = getCoById(coId);
  if (co) {
    return (
      <CoFace
        coKey={co.key}
        factionCode={factionCode}
        isDecorative={isDecorative}
        xstyle={xstyle}
      />
    );
  }
  const name = label ?? "No commander yet";
  return (
    <HStack
      as="span"
      aria-hidden={isDecorative ? true : undefined}
      aria-label={isDecorative ? undefined : name}
      role={isDecorative ? undefined : "img"}
      xstyle={[
        styles.crest,
        factionCode !== null &&
          styles.crestGround(factionColorVar(factionCode, isYours ? "accent" : "soft")),
        xstyle,
      ]}
    >
      {factionCode ? <FactionLogo factionCode={factionCode} isLabelHidden size={14} /> : null}
    </HStack>
  );
}

const styles = stylex.create({
  vs: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    minInlineSize: 0,
    color: colorVars["--color-text-primary"],
    fontWeight: 600,
    fontSize: awbrnVars.text13_5,
  },
  name: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  stack: {
    display: "inline-flex",
    alignItems: "center",
  },
  stacked: {
    marginInlineStart: {
      default: "2px",
      ":first-child": 0,
    },
  },
  crest: {
    display: "inline-grid",
    placeItems: "center",
    flexShrink: 0,
    inlineSize: "32px",
    blockSize: "32px",
    backgroundColor: awbrnVars.ink700,
  },
  crestGround: (color: string) => ({
    backgroundColor: color,
  }),
  more: {
    fontSize: textSizeVars["--font-size-sm"],
    fontWeight: 600,
    color: colorVars["--color-text-secondary"],
  },
});
