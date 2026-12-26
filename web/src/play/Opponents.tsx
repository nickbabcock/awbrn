import { HStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";

/**
 * A seat's commander by face. One not chosen, or sealed until the match
 * starts, is its army's crest.
 */
export function SeatFace({
  coId,
  factionCode,
  isDecorative = false,
  isFullColor = false,
  label,
}: {
  coId: number | null;
  factionCode: string | null;
  isDecorative?: boolean;
  /** The crest on the army's full color, not its soft one. */
  isFullColor?: boolean;
  /** Names a seat with no commander; a chosen commander names itself. */
  label?: string;
}) {
  const co = getCoById(coId);
  if (co) {
    return <CoFace coKey={co.key} factionCode={factionCode} isDecorative={isDecorative} />;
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
          styles.crestGround(factionColorVar(factionCode, isFullColor ? "accent" : "soft")),
      ]}
    >
      {factionCode ? <FactionLogo factionCode={factionCode} isLabelHidden size={14} /> : null}
    </HStack>
  );
}

const styles = stylex.create({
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
});
