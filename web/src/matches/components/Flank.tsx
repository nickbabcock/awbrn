import type { ReactNode } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import {
  activateLabel,
  ArmyFace,
  coName,
  coPower,
  formatFigure,
  fundsOf,
  outMark,
  powerName,
  PowerStars,
  teamName,
  type ArmyClock,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { Kbd } from "#/matches/components/MatchKeys.tsx";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { teamFromId } from "#/matches/teams.ts";
import type { ArmedPowerState } from "#/matches/components/useArmedPower.ts";
import { readPowerMeter } from "#/replay/power_meter.ts";
import { Button } from "#/ui/Button.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import type { ChargeRange, PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

/** Which side of the board an army stands on. Its commander faces the board. */
export type FlankSide = "near" | "far";

/**
 * One army's side of the match screen, the brighter for being on the move. `children` stand
 * under the army, and `foot` holds the keys at the bottom, which never move.
 */
export function ArmyFlank({
  children,
  foot,
  gain,
  head,
  isCrowded = false,
  isLit,
  isTimed,
  onOpen,
  power,
  say,
  side,
  stand,
  view,
  viewerTeam = null,
  words,
}: {
  children?: ReactNode;
  foot?: ReactNode;
  /** The power charge an aimed attack gives this army. */
  gain?: ChargeRange;
  head: ReactNode;
  /** Other armies are listed under this one: its commander gives them room. */
  isCrowded?: boolean;
  /** Wears the full color at its head: the army on the move, unless said. */
  isLit?: boolean;
  /** A match with clocks. Without them the funds are the big figure. */
  isTimed: boolean;
  /** Opens the army sheet (the CO, the powers, the faction picker), where there is one to open. */
  onOpen?: () => void;
  /** The viewer's hold on this army's power. */
  power?: ArmedPowerState;
  /** What heads the side: "Your turn". */
  say?: string | null;
  side: FlankSide;
  /** Who stands at its head, where it is not its commander. */
  stand?: ReactNode;
  view: ArmyView;
  viewerTeam?: number | null;
  /** What whoever stands there says, under their picture, which takes the height it can. */
  words?: ReactNode;
}) {
  const { army, clock, fall } = view;
  const entry = army.entry;
  const code = entry.displayFactionCode;
  const isOn = isLit ?? army.isActive;
  const team = teamFromId(entry.team);
  const funds = fundsOf(view);
  const income = view.isRecordOnly ? undefined : entry.stats.income;
  // An army with nothing to spend and nothing to come is told of no money.
  const hasMoney = funds !== null && (entry.stats.funds !== 0 || income !== 0);
  const speaks = words !== undefined;
  return (
    <section
      data-army={code}
      aria-label={army.name}
      className={css(styles.flank, { backgroundColor: "army.wash", color: "army.text" })}
    >
      <div
        data-army={code}
        className={css(styles.head, speaks && styles.headSpeaking, {
          backgroundColor: isOn ? "army.accent" : "army.soft",
          color: isOn ? "army.on" : "army.text",
        })}
      >
        <span className={css({ display: "flex", alignItems: "center" }, styles.bar)}>{head}</span>
        {/* The name under it opens the sheet too, for the keyboard and in a
            window with no room for the picture. */}
        <button
          aria-hidden="true"
          disabled={!onOpen}
          onClick={onOpen}
          // A press leaves the focus where it was, not on a key nobody can hear.
          onMouseDown={(event) => event.preventDefault()}
          tabIndex={-1}
          type="button"
          className={css(
            styles.stand,
            isCrowded && styles.standCrowded,
            speaks && styles.standSpeaking,
          )}
        >
          <span
            data-army={code}
            className={css(styles.steps, side === "far" && styles.stepsFar, {
              backgroundColor: isOn ? "army.dark" : "army.wash",
            })}
          />
          {stand ?? (
            <CoArt
              coKey={entry.coKey}
              facing={side === "near" ? "right" : "left"}
              isOut={entry.eliminated}
            />
          )}
        </button>
        {speaks ? <div className={css(styles.words)}>{words}</div> : null}
        {say ? (
          <span aria-hidden="true" className={css(styles.say, say.length > 10 && styles.sayLong)}>
            {say}
          </span>
        ) : null}
        <button
          aria-haspopup="dialog"
          aria-label={[
            `${army.name}${view.isViewer ? " (you)" : ""}`,
            onOpen && coName(entry),
            teamName(entry),
            isOn && !say ? "on the move" : null,
          ]
            .filter(Boolean)
            .join(", ")
            .concat(onOpen ? ": open army details" : "")}
          disabled={!onOpen}
          onClick={onOpen}
          type="button"
          className={css(styles.who)}
        >
          <FactionCrest factionCode={code} size={14} />
          <b className={css(styles.name, entry.eliminated && styles.struck)}>{army.name}</b>
          <span className={css(styles.co)}>{entry.coName ?? ""}</span>
          {team === null ? null : (
            <TeamTag isMine={team === viewerTeam} onInk size={18} team={team} />
          )}
        </button>
        {entry.eliminated ? (
          <span className={css(styles.out)}>{fall?.reason ?? "Out"}</span>
        ) : isTimed ? (
          <BigClock clock={clock} isOn={isOn} />
        ) : hasMoney ? (
          <span className={css(styles.clock, isOn ? styles.clockLong : styles.clockLongOff)}>
            <VisuallyHidden>Funds: </VisuallyHidden>
            {funds}
          </span>
        ) : null}
      </div>
      {!hasMoney || entry.eliminated ? null : (
        <span className={css(styles.money)}>
          {isTimed ? (
            <b key={funds} className={css(styles.figure)}>
              <VisuallyHidden>Funds: </VisuallyHidden>
              {funds}
            </b>
          ) : null}
          {income === undefined ? null : (
            <span key={`+${income}`} className={css(styles.figure, styles.income)}>
              <VisuallyHidden>, income: </VisuallyHidden>+{formatFigure(income)}
            </span>
          )}
        </span>
      )}
      {view.isRecordOnly || entry.eliminated ? null : (
        <PowerBlock entry={entry} gain={gain} power={power} />
      )}
      <div className={css(styles.rest, speaks && styles.restSpeaking)}>{children}</div>
      {foot ? (
        <div className={css({ display: "flex", flexDirection: "column" }, styles.foot)}>{foot}</div>
      ) : null}
    </section>
  );
}

/**
 * One side of the match screen: the army that stands there, or plain ink with
 * the same head and keys until the page knows of one.
 */
export function ArmySide({
  onOpen,
  view,
  ...flank
}: Omit<Parameters<typeof ArmyFlank>[0], "onOpen" | "view"> & {
  onOpen?: (playerId: number) => void;
  view: ArmyView | null;
}) {
  if (view === null) {
    return (
      <div
        className={css({ display: "flex", flexDirection: "column" }, styles.flank, {
          backgroundColor: "sheet",
          color: "text.body",
        })}
      >
        <span className={css({ display: "flex", alignItems: "center" }, styles.bar)}>
          {flank.head}
        </span>
        {flank.foot ? (
          <div className={css({ display: "flex", flexDirection: "column" }, styles.foot)}>
            {flank.foot}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <ArmyFlank {...flank} onOpen={onOpen && (() => onOpen(view.army.entry.playerId))} view={view} />
  );
}

/** The near side's head: the way back and the day. */
export function DayHead({ back, day }: { back: ReactNode; day: number | null }) {
  return (
    <>
      {back}
      {day === null ? null : (
        <b key={day} className={css(styles.day)}>
          Day {day}
        </b>
      )}
    </>
  );
}

/** The clock as the biggest thing on the side. Its room is held until it is known. */
function BigClock({ clock, isOn }: { clock: ArmyClock | null; isOn: boolean }) {
  const isLong = (clock?.value.length ?? 0) > 5;
  return (
    <span
      aria-label={clock?.label}
      role={clock ? "timer" : undefined}
      title={clock?.detail}
      className={css(
        styles.clock,
        !isOn && styles.clockOff,
        isLong && (isOn ? styles.clockLong : styles.clockLongOff),
      )}
    >
      <span
        aria-hidden="true"
        className={css(clock?.pressure === "critical" && isOn && styles.critical)}
      >
        {clock?.value ?? "\u00a0"}
      </span>
    </span>
  );
}

/**
 * The power: its stars, with what an aimed attack is sure to add; its name while in effect; or
 * a key that arms it, which says what it does before anything is spent.
 */
function PowerBlock({
  entry,
  gain,
  power,
}: {
  entry: PlayerRosterEntry;
  gain?: ChargeRange;
  power?: ArmedPowerState;
}) {
  if (readPowerMeter(entry) === null) {
    return <div aria-hidden="true" className={css(styles.powerRoom)} />;
  }
  if (entry.activePower !== undefined) {
    const code = entry.displayFactionCode;
    return (
      <b
        data-army={code}
        className={css(styles.powerOn, { backgroundColor: "army.accent", color: "army.on" })}
      >
        {powerName(entry, entry.activePower)}
        <VisuallyHidden> in effect</VisuallyHidden>
      </b>
    );
  }
  const ready = power?.ready ?? [];
  const armed = ready.length > 0 ? (power?.armed ?? null) : null;
  return (
    <div
      className={css(
        { display: "flex", flexDirection: "column", gap: "0" },
        ready.length > 0 && styles.powerReady,
        armed !== null && styles.powerArmed,
      )}
    >
      <PowerStars entry={entry} gain={gain} size={26} />
      {power && armed !== null ? (
        <>
          <b className={css(styles.powerName)}>{powerName(entry, armed)}</b>
          <span className={css(styles.note)}>{coPower(entry, armed)?.effect}</span>
          <Button
            label="Cancel"
            onClick={power.letGo}
            variant="secondary"
            css={css.raw(quietKey.outline, styles.cancel)}
          />
        </>
      ) : (
        ready.map((level, index) => (
          <button
            aria-keyshortcuts={index === ready.length - 1 ? "P" : undefined}
            aria-label={activateLabel(entry, level)}
            key={level}
            onClick={() => power?.arm(level)}
            type="button"
            className={css(styles.arm)}
          >
            <span className={css(styles.armText)}>{powerName(entry, level)}</span>
            {index === ready.length - 1 ? <Kbd>P</Kbd> : null}
          </button>
        ))
      )}
    </div>
  );
}

/**
 * The armies that do not stand beside the board, in the order they move:
 * three to six armies keep the same two sides, and the rest wait here.
 */
export function OtherArmies({
  onOpen,
  viewerTeam = null,
  views,
}: {
  onOpen: (playerId: number) => void;
  viewerTeam?: number | null;
  views: readonly ArmyView[];
}) {
  if (views.length === 0) return null;
  return (
    <ol aria-label="Next up" className={css(styles.otherList)}>
      {views.map((view) => {
        const { army, clock } = view;
        const entry = army.entry;
        const team = teamFromId(entry.team);
        return (
          <li key={entry.playerId}>
            <button
              data-army={entry.displayFactionCode}
              aria-haspopup="dialog"
              aria-label={otherLabel(view)}
              onClick={() => onOpen(entry.playerId)}
              type="button"
              className={css(styles.other, { backgroundColor: "army.soft", color: "army.text" })}
            >
              <ArmyFace entry={entry} css={styles.otherFace} />
              <span
                className={css(
                  styles.otherText,
                  team === null ? styles.otherAlone : styles.otherUnderTag,
                )}
              >
                <b
                  className={css(styles.name, entry.eliminated && styles.struck, styles.otherName)}
                >
                  {army.name}
                </b>
                <span className={css(styles.otherFigure)}>
                  {entry.eliminated ? "Out" : (fundsOf(view) ?? entry.coName ?? "")}
                </span>
              </span>
              {team === null ? null : (
                <TeamTag isDecorative isMine={team === viewerTeam} onInk size={18} team={team} />
              )}
              {clock && !entry.eliminated ? (
                <span className={css(styles.otherClock)}>{clock.value}</span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** An army named with its figures, for a cell that opens its sheet. */
export function otherLabel({ army, clock, fall }: ArmyView): string {
  const entry = army.entry;
  return [
    army.name,
    coName(entry),
    teamName(entry),
    entry.eliminated ? outMark(fall) : null,
    entry.eliminated ? null : (clock?.label ?? null),
    "open army details",
  ]
    .filter(Boolean)
    .join(", ");
}

const styles = {
  flank: css.raw({
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: {
      base: "2.5",
      _flankWide: "[13px]",
      _flankShort: "2",
      _flankShorter: "2",
      _flankSide: "2",
    },
    minInlineSize: "0",
    blockSize: "100%",
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
    paddingBlockEnd: { base: "3.5", _flankWide: "6", _flankSide: "2.5" },
    overflow: "hidden",
  }),
  // The side's color is taken in steps of a tile, as ground is on the board.
  head: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "relative",
    flexShrink: "0",
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankSide: "[-10px]" },
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
    // Beside the clock, tall enough to hold a face to the chin.
    minBlockSize: { _flankShorterRoomy: "176px" },
    paddingBlockEnd: { base: "3", _flankWide: "4.5", _flankSide: "2.5" },
    // Where the picture stands at the head's end, the step would cut its face.
    clipPath: {
      base: "polygon(0 0, 100% 0, 100% calc(100% - 48px), calc(100% - 48px) calc(100% - 48px), calc(100% - 48px) 100%, 0 100%)",
      _flankShorterRoomy: "none",
      _flankSide: "none",
    },
  }),
  bar: css.raw({
    minBlockSize: { base: "48px", _flankWide: "56px", _flankSide: "44px" },
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankSide: "[-10px]" },
    paddingInline: { base: "1.5", _flankWide: "3.5", _flankSide: "0.5" },
  }),
  day: css.raw({
    paddingInlineStart: "1",
    fontSize: { base: "22", _flankWide: "[28px]", _flankSide: "18" },
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.02em",
    lineHeight: "1",
    transformOrigin: "0 50%",
    animationName: { base: "hit", _reducedMotion: "none" },
    animationDuration: "280ms",
    animationTimingFunction: "[cubic-bezier(.2, .8, .2, 1)]",
  }),
  // In a short window with the width for it, at the head's end.
  stand: css.raw({
    position: { base: "relative", _flankShorterRoomy: "absolute" },
    insetBlock: { _flankShorterRoomy: "48px 0" },
    insetInlineEnd: { _flankShorterRoomy: "0" },
    inlineSize: { _flankShorterRoomy: "104px" },
    display: { base: "block", _flankShorterNarrowLow: "none", _flankSide: "none" },
    flexShrink: "0",
    blockSize: {
      base: "206px",
      _flankWide: "260px",
      _flankShort: "132px",
      _flankShorterNarrow: "120px",
      _flankShorterRoomy: "auto",
    },
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankShorterRoomy: "0" },
    marginBlockEnd: { base: "3", _flankShorterRoomy: "0" },
    padding: "0",
    overflow: "hidden",
    borderStyle: "none",
    backgroundColor: "transparent",
    cursor: { base: "pointer", _disabled: "default" },
  }),
  standCrowded: css.raw({
    blockSize: {
      base: "148px",
      _flankWide: "206px",
      _flankShort: "132px",
      _flankShorterNarrow: "120px",
      _flankShorterRoomy: "auto",
    },
  }),
  // The picture gives way before the words do.
  headSpeaking: css.raw({ flexShrink: "1", minBlockSize: { base: "0", _flankShorterRoomy: "0" } }),
  standSpeaking: css.raw({
    flexShrink: "[9999]",
    minBlockSize: "64px",
    blockSize: {
      base: "42cqh",
      _flankWide: "42cqh",
      _flankShort: "42cqh",
      _flankShorterNarrow: "42cqh",
      _flankShorterRoomy: "auto",
    },
  }),
  words: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "1",
    minBlockSize: { base: "[3lh]", _empty: "0" },
    overflowY: "auto",
    gap: "2",
    // Beside the picture, where it stands at the head's end.
    paddingInlineEnd: { _flankShorterRoomy: "[96px]" },
    marginBlockEnd: { base: "2.5", _empty: "0" },
    fontSize: {
      base: "18",
      _flankWide: "[24px]",
      _flankShort: "16",
      _flankShorter: "15",
      _flankSide: "13",
    },
  }),
  steps: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inset: "0",
    clipPath:
      "polygon(0 100%, 0 68%, 22.2% 68%, 22.2% 36%, 44.4% 36%, 44.4% 4%, 66.6% 4%, 66.6% 0, 100% 0, 100% 100%)",
  }),
  stepsFar: css.raw({ transform: "scaleX(-1)", opacity: "0.7" }),
  say: css.raw({
    marginBlockStart: { _flankShorter: "2" },
    marginBlockEnd: "[7px]",
    fontSize: { base: "[30px]", _flankWide: "[56px]", _flankSide: "22" },
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.025em",
    lineHeight: "0.95",
    whiteSpace: "nowrap",
  }),
  sayLong: css.raw({
    fontSize: { base: "[19px]", _flankWide: "[34px]", _flankSide: "16" },
    lineHeight: "1.1",
    whiteSpace: "normal",
  }),
  who: css.raw({
    position: { base: "relative", _flankSide: "static" },
    display: "flex",
    alignItems: "center",
    gap: "[7px]",
    minInlineSize: "0",
    minBlockSize: "24px",
    padding: "0",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    fontSize: { base: "15", _flankWide: "[19px]" },
    fontWeight: "600",
    textAlign: "start",
    cursor: { base: "pointer", _disabled: "default" },
    outlineColor: { _focusVisible: "currentColor" },
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
    // A phone held sideways has no picture to press: all of the head under
    // its bar is the key.
    _after: {
      content: { _flankSide: '""' },
      position: "absolute",
      insetBlock: "44px 0",
      insetInline: "0",
    },
  }),
  name: css.raw({
    flexShrink: "0",
    maxInlineSize: "calc(100% - 21px)",
    minInlineSize: "0",
    overflow: "hidden",
    fontWeight: "850",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  // The picture says who commands; the name stands where there is no picture.
  co: css.raw({
    display: { base: "none", _flankShorterNarrowLow: "inline" },
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  struck: css.raw({ textDecorationLine: "line-through" }),
  out: css.raw({ marginBlockStart: "1.5", fontSize: "15", fontWeight: "700" }),
  // One height whatever it says, so nothing under it moves as it runs down.
  clock: css.raw({
    display: "flex",
    alignItems: "flex-end",
    blockSize: {
      base: "74px",
      _flankWide: "93px",
      _flankShort: "61px",
      _flankShorter: "47px",
      _flankSide: "47px",
    },
    marginBlockStart: { base: "2.5", _flankSide: "1.5" },
    marginInlineStart: "[-2px]",
    fontSize: {
      base: "[92px]",
      _flankWide: "[116px]",
      _flankShort: "[76px]",
      _flankShorter: "[58px]",
      _flankSide: "[58px]",
    },
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    letterSpacing: "-0.01em",
    lineHeight: "0.8",
    whiteSpace: "nowrap",
  }),
  clockOff: css.raw({
    blockSize: {
      base: "48px",
      _flankWide: "77px",
      _flankShort: "48px",
      _flankShorter: "39px",
      _flankSide: "29px",
    },
    fontSize: {
      base: "[60px]",
      _flankWide: "[96px]",
      _flankShort: "[60px]",
      _flankShorter: "[48px]",
      _flankSide: "[36px]",
    },
  }),
  clockLong: css.raw({
    blockSize: {
      base: "45px",
      _flankWide: "74px",
      _flankShort: "45px",
      _flankShorter: "39px",
      _flankSide: "34px",
    },
    fontSize: {
      base: "[56px]",
      _flankWide: "[92px]",
      _flankShort: "[56px]",
      _flankShorter: "[48px]",
      _flankSide: "[42px]",
    },
  }),
  clockLongOff: css.raw({
    blockSize: {
      base: "37px",
      _flankWide: "58px",
      _flankShort: "37px",
      _flankShorter: "37px",
      _flankSide: "26px",
    },
    fontSize: {
      base: "[46px]",
      _flankWide: "[72px]",
      _flankShort: "[46px]",
      _flankShorter: "[46px]",
      _flankSide: "[32px]",
    },
  }),
  // Nearly out of time: the clock turns inside out.
  critical: css.raw({
    display: "inline-block",
    paddingBlock: "[0.1em]",
    paddingInline: "[0.08em]",
    backgroundColor: "ink.900",
    color: "text",
  }),
  // The funds and what the next turn adds to them.
  money: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: "[4px 10px]",
    flexShrink: "0",
  }),
  figure: css.raw({
    fontSize: {
      base: "[36px]",
      _flankWide: "[46px]",
      _flankShort: "[30px]",
      _flankShorter: "[30px]",
      _flankSide: "24",
    },
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "0.95",
    transformOrigin: "0 100%",
    animationName: { base: "hit", _reducedMotion: "none" },
    animationDuration: "280ms",
    animationTimingFunction: "[cubic-bezier(.2, .8, .2, 1)]",
  }),
  income: css.raw({
    fontSize: {
      base: "24",
      _flankWide: "[30px]",
      _flankShort: "20",
      _flankShorter: "20",
      _flankSide: "17",
    },
    fontWeight: "700",
  }),
  // Yours to use: the block turns to ink and stands out from the ground.
  // Held sideways it gives way and scrolls, so the keys under it never leave.
  powerReady: css.raw({
    flexShrink: { base: "0", _flankSide: "1" },
    minBlockSize: { _flankSide: "0" },
    overflowY: { _flankSide: "auto" },
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankSide: "[-10px]" },
    paddingBlock: { base: "[10px 11px]", _flankSide: "[7px]" },
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
    backgroundColor: "ink.900",
    color: "text",
  }),
  powerOn: css.raw({
    flexShrink: "0",
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankSide: "[-10px]" },
    paddingBlock: { base: "[9px]", _flankSide: "[5px]" },
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
    fontSize: { base: "18", _flankWide: "26", _flankSide: "15" },
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.01em",
    lineHeight: "1.15",
  }),
  powerArmed: css.raw({
    outlineColor: "text",
    outlineOffset: "-3px",
    outlineStyle: "solid",
    outlineWidth: "3px",
  }),
  powerRoom: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    blockSize: "26px",
  }),
  powerName: css.raw({
    marginBlockStart: "1.5",
    fontSize: { base: "18", _flankWide: "26", _flankSide: "15" },
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.01em",
    lineHeight: "1.15",
  }),
  note: css.raw({
    marginBlockStart: "[3px]",
    fontSize: { base: "12.5", _flankWide: "15" },
    fontWeight: "600",
    lineHeight: "1.3",
  }),
  armText: css.raw({ minInlineSize: "0", lineHeight: "1.1" }),
  arm: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "2",
    minBlockSize: "44px",
    marginBlockStart: "2",
    marginInline: "[-6px]",
    paddingBlock: "1.5",
    paddingInline: "2",
    borderColor: "mark",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: { base: "transparent", _hover: "ink.800", _active: "ink.800" },
    color: "inherit",
    fontSize: { base: "18", _flankWide: "26", _flankSide: "15" },
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.01em",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  cancel: css.raw({ marginBlockStart: "2.5", inlineSize: "100%" }),
  // The one part that gives way: what stands under the army at its head, and
  // its lists at its foot. It is cut short before it can cover the keys.
  rest: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    flexShrink: "1",
    gap: "2.5",
    minBlockSize: "0",
    overflowY: "clip",
  }),
  // The picture over it gives way instead.
  restSpeaking: css.raw({ flexShrink: "0" }),
  foot: css.raw({ flexShrink: "0", gap: { base: "2.5", _flankSide: "1.5" } }),
  otherList: css.raw({
    display: "grid",
    flexShrink: "0",
    // On a phone held sideways, two to a row: a face and the funds.
    gridTemplateColumns: { base: "minmax(0, 1fr)", _flankSide: "repeat(2, minmax(0, 1fr))" },
    gap: "0.5",
    margin: "0",
    marginInline: { base: "[-14px]", _flankWide: "[-28px]", _flankSide: "[-10px]" },
    padding: "0",
    listStyle: "none",
  }),
  other: css.raw({
    display: { base: "flex", _flankSide: "grid" },
    // Held sideways: the face, and beside it the team's letter over the funds.
    gridTemplateColumns: "32px minmax(0, 1fr)",
    alignItems: "center",
    columnGap: "2",
    inlineSize: "100%",
    blockSize: {
      base: "40px",
      _flankShort: "32px",
      _flankShorter: "32px",
      _flankSide: "44px",
      _coarse: "44px",
    },
    paddingBlock: "0",
    paddingInlineStart: "0",
    paddingInlineEnd: "2.5",
    borderStyle: "none",
    fontSize: "13",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  otherFace: css.raw({
    alignSelf: "stretch",
    gridRow: "1 / 3",
    inlineSize: { base: "40px", _flankSide: "32px" },
  }),
  otherUnderTag: css.raw({ gridColumn: "2", gridRow: "2" }),
  otherAlone: css.raw({ gridColumn: "2", gridRow: "1 / 3" }),
  // Too narrow for a name held sideways: the face and the color stand for it.
  otherName: css.raw({ display: { base: "inline", _flankSide: "none" } }),
  otherText: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    minInlineSize: "0",
    lineHeight: "1.15",
  }),
  otherFigure: css.raw({
    textStyle: "figure",
    fontSize: "14",
    fontStretch: "75%",
    fontWeight: "800",
  }),
  otherClock: css.raw({
    textStyle: "figure",
    display: { base: "inline", _flankSide: "none" },
    fontSize: "20",
    fontStretch: "62%",
    fontWeight: "900",
  }),
};
