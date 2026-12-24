import { HStack, Stack } from "@astryxdesign/core/Stack";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import * as stylex from "@stylexjs/stylex";
import { PortraitSprite } from "#/components/CoFace.tsx";
import { DEFAULT_CO_PORTRAIT_KEY, getCoPortrait } from "#/components/co_portraits.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import {
  ArmyFace,
  coName,
  formatFigure,
  powerName,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { otherLabel } from "#/matches/components/Flank.tsx";
import type { Flanks } from "#/matches/components/flanks.ts";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { teamFromId } from "#/matches/teams.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";

/**
 * A phone's armies in one line over the board, and from three armies a row of the rest. Each
 * opens its army's sheet.
 */
export function Scoreline({
  flanks,
  isLit = ({ army }) => army.isActive,
  isOver = false,
  onOpen,
  viewerTeam = null,
}: {
  flanks: Flanks;
  /** Which side wears the full color: the army on the move, unless said. */
  isLit?: (view: ArmyView) => boolean;
  /** The match has ended: the lit side won, and nobody is on the move. */
  isOver?: boolean;
  onOpen: (playerId: number) => void;
  viewerTeam?: number | null;
}) {
  const { near, far, others } = flanks;
  // One size for both, which the longer of them sets.
  const isClockLong = [near, far].some((view) => (view?.clock?.value.length ?? 0) > 5);
  return (
    <>
      <HStack gap={0}>
        {near ? (
          <Half
            isClockLong={isClockLong}
            isLit={isLit(near)}
            isOver={isOver}
            onOpen={onOpen}
            side="near"
            view={near}
            viewerTeam={viewerTeam}
          />
        ) : null}
        {far ? (
          <Half
            isClockLong={isClockLong}
            isLit={isLit(far)}
            isOver={isOver}
            onOpen={onOpen}
            side="far"
            view={far}
            viewerTeam={viewerTeam}
          />
        ) : null}
      </HStack>
      {others.length === 0 ? null : (
        <ol aria-label="Next up" {...stylex.props(styles.row)}>
          {others.map((view) => {
            const entry = view.army.entry;
            const team = teamFromId(entry.team);
            return (
              <li key={entry.playerId} {...stylex.props(styles.cellItem)}>
                <button
                  aria-haspopup="dialog"
                  aria-label={otherLabel(view)}
                  onClick={() => onOpen(entry.playerId)}
                  type="button"
                  {...stylex.props(
                    styles.cell,
                    styles.colors(
                      factionColorVar(entry.displayFactionCode, "wash"),
                      factionColorVar(entry.displayFactionCode, "text"),
                    ),
                  )}
                >
                  <ArmyFace entry={entry} xstyle={styles.cellFace} />
                  <Stack as="span" xstyle={styles.cellText}>
                    <b {...stylex.props(styles.name, entry.eliminated && styles.struck)}>
                      {view.army.name}
                    </b>
                    <HStack as="span" xstyle={styles.underName}>
                      <b {...stylex.props(styles.cellClock)}>
                        {entry.eliminated ? "Out" : (view.clock?.value ?? fundsOf(view) ?? "")}
                      </b>
                      {team === null ? null : (
                        <TeamTag
                          isDecorative
                          isMine={team === viewerTeam}
                          onInk
                          size={18}
                          team={team}
                        />
                      )}
                    </HStack>
                  </Stack>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

function fundsOf({ army, isRecordOnly }: ArmyView): string | null {
  const funds = army.entry.stats.funds;
  return isRecordOnly || funds === undefined ? null : formatFigure(funds);
}

function Half({
  isClockLong,
  isLit: isOn,
  isOver,
  onOpen,
  side,
  view,
  viewerTeam,
}: {
  isClockLong: boolean;
  isLit: boolean;
  isOver: boolean;
  onOpen: (playerId: number) => void;
  side: "near" | "far";
  view: ArmyView;
  viewerTeam: number | null;
}) {
  const { army, clock, isViewer } = view;
  const entry = army.entry;
  const code = entry.displayFactionCode;
  const team = teamFromId(entry.team);
  const isFar = side === "far";
  const portrait = getCoPortrait(entry.coKey);
  const funds = fundsOf(view);
  // It stands where the name does, which the army's face and color still give.
  // The viewer's own is in the dock.
  const power =
    entry.activePower === undefined || isViewer ? null : powerName(entry, entry.activePower);
  return (
    <button
      aria-haspopup="dialog"
      onClick={() => onOpen(entry.playerId)}
      type="button"
      {...stylex.props(
        styles.half,
        isFar && styles.halfFar,
        styles.colors(
          factionColorVar(code, isOn ? "accent" : "wash"),
          factionColorVar(code, isOn ? "on" : "text"),
        ),
      )}
    >
      <Stack
        aria-hidden="true"
        as="span"
        xstyle={[
          styles.stand,
          styles.fill(factionColorVar(code, isOn ? "dark" : "soft")),
          // The portraits look left, so the near one is turned to face the board.
          !isFar && styles.turned,
          entry.eliminated && styles.out,
        ]}
      >
        {portrait?.key === DEFAULT_CO_PORTRAIT_KEY ? (
          <FactionLogo factionCode={code} isLabelHidden size={42} />
        ) : portrait ? (
          <PortraitSprite portrait={portrait} scale={2} xstyle={styles.face} />
        ) : null}
      </Stack>
      <Stack as="span" xstyle={[styles.text, isFar && styles.textFar]}>
        {power === null ? (
          <b {...stylex.props(styles.name, entry.eliminated && styles.struck)}>{army.name}</b>
        ) : (
          <>
            <VisuallyHidden>{army.name}</VisuallyHidden>
            <b
              {...stylex.props(
                styles.name,
                styles.power,
                styles.colors(factionColorVar(code, "accent"), factionColorVar(code, "on")),
              )}
            >
              {power}
              <VisuallyHidden> in effect</VisuallyHidden>
            </b>
          </>
        )}
        <VisuallyHidden>
          {`${isViewer ? " (you)" : ""}, ${coName(entry)}${isOn ? (isOver ? ", won" : ", on the move") : ""}. `}
        </VisuallyHidden>
        <HStack as="span" xstyle={[styles.underName, isFar && styles.underNameFar]}>
          {entry.eliminated ? (
            <b {...stylex.props(styles.funds)}>Out</b>
          ) : funds === null ? null : (
            <b {...stylex.props(styles.funds)}>
              <VisuallyHidden>Funds: </VisuallyHidden>
              {funds}
            </b>
          )}
          {team === null ? null : (
            <TeamTag isMine={team === viewerTeam} onInk size={18} team={team} />
          )}
        </HStack>
      </Stack>
      {clock && !entry.eliminated ? (
        <b {...stylex.props(styles.clock, isClockLong && styles.clockLong)}>
          <VisuallyHidden>{clock.label}</VisuallyHidden>
          <span
            aria-hidden="true"
            {...stylex.props(clock.pressure === "critical" && isOn && styles.critical)}
          >
            {clock.value}
          </span>
        </b>
      ) : null}
    </button>
  );
}

const styles = stylex.create({
  half: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
    blockSize: "56px",
    padding: 0,
    paddingInlineEnd: "8px",
    borderStyle: "none",
    fontFamily: "inherit",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-3px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "3px",
  },
  halfFar: {
    flexDirection: "row-reverse",
    paddingInlineStart: "8px",
    paddingInlineEnd: 0,
    textAlign: "end",
  },
  colors: (ground: string, text: string) => ({
    backgroundColor: ground,
    color: text,
  }),
  fill: (ground: string) => ({
    backgroundColor: ground,
  }),
  stand: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    inlineSize: "52px",
    blockSize: "56px",
    overflow: "hidden",
  },
  turned: {
    transform: "scaleX(-1)",
  },
  face: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineStart: "-6px",
  },
  out: {
    filter: "grayscale(1)",
    opacity: 0.6,
  },
  text: {
    display: "flex",
    flexDirection: "column",
    gap: "3px",
    flexGrow: 1,
    minInlineSize: 0,
  },
  textFar: {
    alignItems: "flex-end",
  },
  underName: {
    alignItems: "center",
    gap: "5px",
  },
  underNameFar: {
    flexDirection: "row-reverse",
  },
  name: {
    maxInlineSize: "100%",
    minInlineSize: 0,
    overflow: "hidden",
    fontSize: "13px",
    fontStretch: "75%",
    fontWeight: 850,
    lineHeight: 1.1,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  power: {
    paddingBlock: "1px",
    paddingInline: "4px",
  },
  struck: {
    textDecorationLine: "line-through",
  },
  funds: {
    fontSize: "19px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.95,
    whiteSpace: "nowrap",
  },
  clock: {
    flexShrink: 0,
    fontSize: "34px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
  clockLong: {
    fontSize: "22px",
  },
  critical: {
    paddingInline: "3px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  row: {
    display: "flex",
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  cellItem: {
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
  },
  cell: {
    display: "flex",
    alignItems: "center",
    gap: "5px",
    inlineSize: "100%",
    blockSize: "44px",
    padding: 0,
    borderStyle: "none",
    fontFamily: "inherit",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-3px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "3px",
  },
  cellFace: {
    alignSelf: "stretch",
    inlineSize: "34px",
  },
  cellText: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minInlineSize: 0,
    paddingInlineEnd: "2px",
  },
  cellClock: {
    fontSize: "16px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
});
