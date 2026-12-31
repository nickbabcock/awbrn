import { PortraitSprite } from "#/components/CoFace.tsx";
import { getCoPortrait } from "#/components/co_portraits.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import {
  ArmyFace,
  coName,
  fundsOf,
  powerName,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { ledgerWords, otherLabel } from "#/matches/components/Flank.tsx";
import type { Flanks } from "#/matches/components/flanks.ts";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { teamFromId } from "#/matches/teams.ts";
import { css } from "#styled/css";
import { HStack, VisuallyHidden } from "#styled/jsx";

/**
 * A phone's armies in one line over the board, and from three armies a row of the rest. Each
 * opens its army's sheet.
 */
export function Scoreline({
  flanks,
  isLit,
  isOver,
  onOpen,
  viewerTeam = null,
}: {
  flanks: Flanks;
  /** Which side wears the full color: the army on the move, or the winner. */
  isLit: (view: ArmyView) => boolean;
  /** The match has ended: the lit side won, and nobody is on the move. */
  isOver: boolean;
  onOpen: (playerId: number) => void;
  viewerTeam?: number | null;
}) {
  const { near, far, others } = flanks;
  return (
    <>
      <HStack gap="0">
        {near ? (
          <Half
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
        <ol aria-label="Next up" className={css(styles.row)}>
          {others.map((view) => {
            const entry = view.army.entry;
            const team = teamFromId(entry.team);
            return (
              <li key={entry.playerId} className={css(styles.cellItem)}>
                <button
                  data-army={entry.displayFactionCode}
                  aria-haspopup="dialog"
                  aria-label={otherLabel(view)}
                  onClick={() => onOpen(entry.playerId)}
                  type="button"
                  className={css(styles.cell, { backgroundColor: "army.wash", color: "army.text" })}
                >
                  <ArmyFace entry={entry} css={styles.cellFace} />
                  <span className={css(styles.cellText)}>
                    <b className={css(styles.name, entry.eliminated && styles.struck)}>
                      {view.army.name}
                    </b>
                    <span className={css({ display: "flex" }, styles.underName)}>
                      <b className={css(styles.cellClock)}>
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
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

function Half({
  isLit: isOn,
  isOver,
  onOpen,
  side,
  view,
  viewerTeam,
}: {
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
      data-army={code}
      aria-haspopup="dialog"
      onClick={() => onOpen(entry.playerId)}
      type="button"
      className={css(styles.half, isFar && styles.halfFar, {
        backgroundColor: isOn ? "army.accent" : "army.wash",
        color: isOn ? "army.on" : "army.text",
      })}
    >
      <span
        data-army={code}
        aria-hidden="true"
        className={css(
          styles.stand,
          { backgroundColor: isOn ? "army.dark" : "army.soft" },
          !isFar && styles.turned,
          entry.eliminated && styles.out,
        )}
      >
        {portrait ? (
          <PortraitSprite portrait={portrait} scale={2} css={styles.face} />
        ) : (
          <FactionLogo factionCode={code} isLabelHidden size={42} />
        )}
      </span>
      <span className={css(styles.text, isFar && styles.textFar)}>
        {power === null ? (
          <b className={css(styles.name, entry.eliminated && styles.struck)}>{army.name}</b>
        ) : (
          <>
            <VisuallyHidden>{army.name}</VisuallyHidden>
            <b
              data-army={code}
              className={css(styles.name, styles.power, {
                backgroundColor: "army.accent",
                color: "army.on",
              })}
            >
              {power}
              <VisuallyHidden> in effect</VisuallyHidden>
            </b>
          </>
        )}
        <VisuallyHidden>
          {`${isViewer ? " (you)" : ""}, ${coName(entry)}${isOn ? (isOver ? ", won" : ", on the move") : ""}. `}
        </VisuallyHidden>
        <span className={css({ display: "flex" }, styles.underName, isFar && styles.underNameFar)}>
          {entry.eliminated ? (
            <b className={css(styles.funds)}>Out</b>
          ) : funds === null ? null : (
            <b className={css(styles.funds)}>
              <VisuallyHidden>Funds: </VisuallyHidden>
              {funds}
            </b>
          )}
          {team === null ? null : (
            <TeamTag isMine={team === viewerTeam} onInk size={18} team={team} />
          )}
          {clock && !entry.eliminated ? (
            <b className={css(styles.clock, isFar && styles.clockFar)}>
              <VisuallyHidden>{clock.label}</VisuallyHidden>
              <span
                aria-hidden="true"
                className={css(clock.pressure === "critical" && isOn && styles.critical)}
              >
                {clock.value}
              </span>
            </b>
          ) : null}
        </span>
        {entry.eliminated || view.isRecordOnly ? null : (
          <span className={css({ display: "flex" }, styles.ledger)}>
            {ledgerWords(entry).map((words) => (
              <span key={words}>{words} </span>
            ))}
          </span>
        )}
      </span>
    </button>
  );
}

const styles = {
  half: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1.5",
    flexGrow: "1",
    flexBasis: "0",
    minInlineSize: "0",
    blockSize: "68px",
    padding: "0",
    paddingInlineEnd: "2",
    borderStyle: "none",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-3px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "3px",
  }),
  halfFar: css.raw({
    flexDirection: "row-reverse",
    paddingInlineStart: "2",
    paddingInlineEnd: "0",
    textAlign: "end",
  }),
  stand: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "52px",
    blockSize: "68px",
    overflow: "hidden",
  }),
  turned: css.raw({ transform: "scaleX(-1)" }),
  face: css.raw({ position: "absolute", insetBlockStart: "0", insetInlineStart: "-6px" }),
  out: css.raw({ filter: "grayscale(1)", opacity: "0.6" }),
  text: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "[3px]",
    flexGrow: "1",
    minInlineSize: "0",
  }),
  textFar: css.raw({ alignItems: "flex-end" }),
  underName: css.raw({ alignItems: "center", gap: "[5px]", inlineSize: "100%" }),
  underNameFar: css.raw({ flexDirection: "row-reverse" }),
  clockFar: css.raw({ marginInlineStart: "0", marginInlineEnd: "auto" }),
  name: css.raw({
    maxInlineSize: "100%",
    minInlineSize: "0",
    overflow: "hidden",
    fontSize: "13",
    fontStretch: "75%",
    fontWeight: "850",
    lineHeight: "1.1",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  power: css.raw({ paddingBlock: "[1px]", paddingInline: "1" }),
  struck: css.raw({ textDecorationLine: "line-through" }),
  funds: css.raw({
    fontSize: "[28px]",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "0.95",
    whiteSpace: "nowrap",
  }),
  ledger: css.raw({
    gap: "1.5",
    // As much as a narrow phone has room for beside the face.
    fontSize: "[min(12px, 3vw)]",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "700",
    lineHeight: "1.1",
    whiteSpace: "nowrap",
  }),
  clock: css.raw({
    flexShrink: "0",
    marginInlineStart: "auto",
    fontSize: "[19px]",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "700",
    lineHeight: "1",
    whiteSpace: "nowrap",
  }),
  critical: css.raw({ paddingInline: "[3px]", backgroundColor: "ink.900", color: "text" }),
  row: css.raw({ display: "flex", margin: "0", padding: "0", listStyle: "none" }),
  cellItem: css.raw({ flexGrow: "1", flexBasis: "0", minInlineSize: "0" }),
  cell: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "[5px]",
    inlineSize: "100%",
    blockSize: "44px",
    padding: "0",
    borderStyle: "none",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-3px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "3px",
  }),
  cellFace: css.raw({ alignSelf: "stretch", inlineSize: "34px" }),
  cellText: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    minInlineSize: "0",
    paddingInlineEnd: "0.5",
  }),
  cellClock: css.raw({
    fontSize: "16",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "1",
    whiteSpace: "nowrap",
  }),
};
