import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import {
  activateLabel,
  ArmyFace,
  coName,
  coPower,
  formatFigure,
  outMark,
  powerName,
  PowerStars,
  readyPowers,
  teamName,
  type ArmyClock,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { Kbd, OutlineKey } from "#/matches/components/MatchKeys.tsx";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { teamFromId } from "#/matches/teams.ts";
import { readPowerMeter, type ActivatablePowerLevel } from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { ChargeGain, PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";

/** Which side of the board an army stands on. Its commander faces the board. */
export type FlankSide = "near" | "far";

/** A power chosen but not yet used, and the presses that choose and let go of it. */
export interface PowerArming {
  armed: ActivatablePowerLevel | null;
  onArm: (level: ActivatablePowerLevel) => void;
  onCancel: () => void;
}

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
  view,
  viewerTeam = null,
}: {
  children?: ReactNode;
  foot?: ReactNode;
  /** The power charge an aimed attack gives this army. */
  gain?: ChargeGain;
  head: ReactNode;
  /** Other armies are listed under this one: its commander gives them room. */
  isCrowded?: boolean;
  /** Wears the full color at its head: the army on the move, unless said. */
  isLit?: boolean;
  /** A match with clocks. Without them the funds are the big figure. */
  isTimed: boolean;
  /** Opens the army sheet (the CO, the powers, the faction picker). */
  onOpen: () => void;
  /** Set while the viewer may use this army's power. */
  power?: PowerArming;
  /** What heads the side: "Your turn". */
  say?: string | null;
  side: FlankSide;
  view: ArmyView;
  viewerTeam?: number | null;
}) {
  const { army, clock, fall } = view;
  const entry = army.entry;
  const code = entry.displayFactionCode;
  const isOn = isLit ?? army.isActive;
  const team = teamFromId(entry.team);
  const { funds, income } = view.isRecordOnly ? {} : entry.stats;
  return (
    <section
      aria-label={army.name}
      {...stylex.props(
        styles.flank,
        styles.ground(factionColorVar(code, "wash"), factionColorVar(code, "text")),
      )}
    >
      <VStack
        gap={0}
        xstyle={[
          styles.head,
          styles.ground(
            factionColorVar(code, isOn ? "accent" : "soft"),
            factionColorVar(code, isOn ? "on" : "text"),
          ),
        ]}
      >
        <HStack align="center" as="span" xstyle={styles.bar}>
          {head}
        </HStack>
        {/* The name under it opens the sheet too, for the keyboard and in a
            window with no room for the picture. */}
        <button
          aria-hidden="true"
          onClick={onOpen}
          // A press leaves the focus where it was, not on a key nobody can hear.
          onMouseDown={(event) => event.preventDefault()}
          tabIndex={-1}
          type="button"
          {...stylex.props(styles.stand, isCrowded && styles.standCrowded)}
        >
          <Stack
            as="span"
            xstyle={[
              styles.steps,
              side === "far" && styles.stepsFar,
              styles.fill(factionColorVar(code, isOn ? "dark" : "wash")),
            ]}
          />
          <CoArt
            coKey={entry.coKey}
            facing={side === "near" ? "right" : "left"}
            isOut={entry.eliminated}
          />
        </button>
        {say ? (
          <Text
            aria-hidden="true"
            color="inherit"
            type="inherit"
            xstyle={[styles.say, say.length > 10 && styles.sayLong]}
          >
            {say}
          </Text>
        ) : null}
        <button
          aria-haspopup="dialog"
          aria-label={[
            `${army.name}${view.isViewer ? " (you)" : ""}`,
            coName(entry),
            teamName(entry),
            isOn && !say ? "on the move" : null,
          ]
            .filter(Boolean)
            .join(", ")
            .concat(": open army details")}
          onClick={onOpen}
          type="button"
          {...stylex.props(styles.who)}
        >
          <FactionCrest factionCode={code} size={14} />
          <b {...stylex.props(styles.name, entry.eliminated && styles.struck)}>{army.name}</b>
          <span {...stylex.props(styles.co)}>{entry.coName ?? ""}</span>
          {team === null ? null : (
            <TeamTag isMine={team === viewerTeam} onInk size={18} team={team} />
          )}
        </button>
        {entry.eliminated ? (
          <Text color="inherit" type="inherit" xstyle={styles.out}>
            {fall?.reason ?? "Out"}
          </Text>
        ) : isTimed ? (
          <BigClock clock={clock} isOn={isOn} />
        ) : funds !== undefined ? (
          <Text
            color="inherit"
            type="inherit"
            xstyle={[styles.clock, isOn ? styles.clockLong : styles.clockLongOff]}
          >
            <VisuallyHidden>Funds: </VisuallyHidden>
            {formatFigure(funds)}
          </Text>
        ) : null}
      </VStack>
      {funds === undefined || entry.eliminated ? null : (
        <HStack as="span" xstyle={styles.money}>
          {isTimed ? (
            <b key={funds} {...stylex.props(styles.figure)}>
              <VisuallyHidden>Funds: </VisuallyHidden>
              {formatFigure(funds)}
            </b>
          ) : null}
          {income === undefined ? null : (
            <span key={`+${income}`} {...stylex.props(styles.figure, styles.income)}>
              <VisuallyHidden>, income: </VisuallyHidden>+{formatFigure(income)}
            </span>
          )}
        </HStack>
      )}
      {view.isRecordOnly || entry.eliminated ? null : (
        <PowerBlock entry={entry} gain={gain} power={power} />
      )}
      <VStack xstyle={styles.rest}>{children}</VStack>
      {foot ? <VStack xstyle={styles.foot}>{foot}</VStack> : null}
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
  onOpen: (playerId: number) => void;
  view: ArmyView | null;
}) {
  if (view === null) {
    return (
      <VStack xstyle={[styles.flank, styles.ground(awbrnVars.ink850, awbrnVars.textOnInk)]}>
        <HStack align="center" as="span" xstyle={styles.bar}>
          {flank.head}
        </HStack>
        {flank.foot ? <VStack xstyle={styles.foot}>{flank.foot}</VStack> : null}
      </VStack>
    );
  }
  return <ArmyFlank {...flank} onOpen={() => onOpen(view.army.entry.playerId)} view={view} />;
}

/** The near side's head: the way back and the day. */
export function DayHead({ back, day }: { back: ReactNode; day: number | null }) {
  return (
    <>
      {back}
      {day === null ? null : (
        <b key={day} {...stylex.props(styles.day)}>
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
    // Raw span: Astryx components drop `title`.
    <span
      aria-label={clock?.label}
      role={clock ? "timer" : undefined}
      title={clock?.detail}
      {...stylex.props(
        styles.clock,
        !isOn && styles.clockOff,
        isLong && (isOn ? styles.clockLong : styles.clockLongOff),
      )}
    >
      <span
        aria-hidden="true"
        {...stylex.props(clock?.pressure === "critical" && isOn && styles.critical)}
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
  gain?: ChargeGain;
  power?: PowerArming;
}) {
  if (readPowerMeter(entry) === null) {
    return <Stack aria-hidden="true" xstyle={styles.powerRoom} />;
  }
  if (entry.activePower !== undefined) {
    const code = entry.displayFactionCode;
    return (
      <b
        {...stylex.props(
          styles.powerOn,
          styles.ground(factionColorVar(code, "accent"), factionColorVar(code, "on")),
        )}
      >
        {powerName(entry, entry.activePower)}
        <VisuallyHidden> in effect</VisuallyHidden>
      </b>
    );
  }
  const armed = power?.armed ?? null;
  const ready = power ? readyPowers(entry) : [];
  return (
    <VStack
      gap={0}
      xstyle={[ready.length > 0 && styles.powerReady, armed !== null && styles.powerArmed]}
    >
      <PowerStars entry={entry} gain={gain} size={26} />
      {power && armed !== null ? (
        <>
          <b {...stylex.props(styles.powerName)}>{powerName(entry, armed)}</b>
          <Text color="inherit" type="inherit" xstyle={styles.note}>
            {coPower(entry, armed)?.effect}
          </Text>
          <OutlineKey label="Cancel" onPress={power.onCancel} xstyle={styles.cancel} />
        </>
      ) : (
        ready.map((level, index) => (
          <button
            aria-keyshortcuts={index === ready.length - 1 ? "P" : undefined}
            aria-label={activateLabel(entry, level)}
            key={level}
            onClick={() => power?.onArm(level)}
            type="button"
            {...stylex.props(styles.arm)}
          >
            <span {...stylex.props(styles.armText)}>
              {powerName(entry, level)}
              <span {...stylex.props(styles.note, styles.effect)}>
                {coPower(entry, level)?.effect}
              </span>
            </span>
            {index === ready.length - 1 ? <Kbd>P</Kbd> : null}
          </button>
        ))
      )}
    </VStack>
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
    <ol aria-label="Next up" {...stylex.props(styles.otherList)}>
      {views.map((view) => {
        const { army, clock } = view;
        const entry = army.entry;
        const team = teamFromId(entry.team);
        const funds = view.isRecordOnly ? undefined : entry.stats.funds;
        return (
          <li key={entry.playerId}>
            <button
              aria-haspopup="dialog"
              aria-label={otherLabel(view)}
              onClick={() => onOpen(entry.playerId)}
              type="button"
              {...stylex.props(
                styles.other,
                styles.ground(
                  factionColorVar(entry.displayFactionCode, "soft"),
                  factionColorVar(entry.displayFactionCode, "text"),
                ),
              )}
            >
              <ArmyFace entry={entry} xstyle={styles.otherFace} />
              <Stack
                as="span"
                xstyle={[
                  styles.otherText,
                  team === null ? styles.otherAlone : styles.otherUnderTag,
                ]}
              >
                <b
                  {...stylex.props(
                    styles.name,
                    entry.eliminated && styles.struck,
                    styles.otherName,
                  )}
                >
                  {army.name}
                </b>
                <span {...stylex.props(figureStyles.figure, styles.otherFigure)}>
                  {entry.eliminated
                    ? "Out"
                    : funds === undefined
                      ? (entry.coName ?? "")
                      : formatFigure(funds)}
                </span>
              </Stack>
              {team === null ? null : (
                <TeamTag isDecorative isMine={team === viewerTeam} onInk size={18} team={team} />
              )}
              {clock && !entry.eliminated ? (
                <span {...stylex.props(figureStyles.figure, styles.otherClock)}>{clock.value}</span>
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

/** The side's color taken in steps of a tile, as ground is on the board. */
const HEAD_STEP =
  "polygon(0 0, 100% 0, 100% calc(100% - 48px), calc(100% - 48px) calc(100% - 48px), calc(100% - 48px) 100%, 0 100%)";
const STAND_STEPS =
  "polygon(0 100%, 0 68%, 22.2% 68%, 22.2% 36%, 44.4% 36%, 44.4% 4%, 66.6% 4%, 66.6% 0, 100% 0, 100% 100%)";

const EDGE = { default: "14px", [flankSize.wide]: "28px", [flankSize.side]: "10px" } as const;
const BLEED = { default: "-14px", [flankSize.wide]: "-28px", [flankSize.side]: "-10px" } as const;

// A figure that changes lands a little large, over its own column alone.
const hit = stylex.keyframes({
  from: { transform: "scale(1.12)" },
});

const styles = stylex.create({
  flank: {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: {
      default: "10px",
      [flankSize.wide]: "13px",
      [flankSize.short]: "8px",
      [flankSize.shorter]: "8px",
      [flankSize.side]: "8px",
    },
    minInlineSize: 0,
    blockSize: "100%",
    paddingInline: EDGE,
    paddingBlockEnd: { default: "14px", [flankSize.wide]: "24px", [flankSize.side]: "10px" },
    overflow: "hidden",
  },
  ground: (ground: string, text: string) => ({
    backgroundColor: ground,
    color: text,
  }),
  fill: (ground: string) => ({
    backgroundColor: ground,
  }),
  head: {
    position: "relative",
    flexShrink: 0,
    marginInline: BLEED,
    paddingInline: EDGE,
    // Beside the clock, tall enough to hold a face to the chin.
    minBlockSize: { default: null, [flankSize.shorterRoomy]: "176px" },
    paddingBlockEnd: { default: "12px", [flankSize.wide]: "18px", [flankSize.side]: "10px" },
    // Where the picture stands at the head's end, the step would cut its face.
    clipPath: {
      default: HEAD_STEP,
      [flankSize.shorterRoomy]: "none",
      [flankSize.side]: "none",
    },
  },
  bar: {
    minBlockSize: { default: "48px", [flankSize.wide]: "56px", [flankSize.side]: "44px" },
    marginInline: BLEED,
    paddingInline: { default: "6px", [flankSize.wide]: "14px", [flankSize.side]: "2px" },
  },
  day: {
    paddingInlineStart: "4px",
    fontSize: { default: "22px", [flankSize.wide]: "28px", [flankSize.side]: "18px" },
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.02em",
    lineHeight: 1,
    transformOrigin: "0 50%",
    animationName: { default: hit, [pageLayout.reducedMotionMedia]: "none" },
    animationDuration: "280ms",
    animationTimingFunction: "cubic-bezier(.2, .8, .2, 1)",
  },
  // In a short window with the width for it, at the head's end.
  stand: {
    position: { default: "relative", [flankSize.shorterRoomy]: "absolute" },
    insetBlock: { default: null, [flankSize.shorterRoomy]: "48px 0" },
    insetInlineEnd: { default: null, [flankSize.shorterRoomy]: 0 },
    inlineSize: { default: null, [flankSize.shorterRoomy]: "104px" },
    display: {
      default: "block",
      [flankSize.shorterNarrowLow]: "none",
      [flankSize.side]: "none",
    },
    flexShrink: 0,
    blockSize: {
      default: "206px",
      [flankSize.wide]: "260px",
      [flankSize.short]: "132px",
      [flankSize.shorterNarrow]: "120px",
      [flankSize.shorterRoomy]: "auto",
    },
    marginInline: {
      default: BLEED.default,
      [flankSize.wide]: "-28px",
      [flankSize.shorterRoomy]: 0,
    },
    marginBlockEnd: { default: "12px", [flankSize.shorterRoomy]: 0 },
    padding: 0,
    overflow: "hidden",
    borderStyle: "none",
    backgroundColor: "transparent",
    cursor: "pointer",
  },
  standCrowded: {
    blockSize: {
      default: "148px",
      [flankSize.wide]: "206px",
      [flankSize.short]: "132px",
      [flankSize.shorterNarrow]: "120px",
      [flankSize.shorterRoomy]: "auto",
    },
  },
  steps: {
    position: "absolute",
    inset: 0,
    clipPath: STAND_STEPS,
  },
  stepsFar: {
    transform: "scaleX(-1)",
    opacity: 0.7,
  },
  say: {
    marginBlockStart: { default: null, [flankSize.shorter]: "8px" },
    marginBlockEnd: "7px",
    fontSize: { default: "30px", [flankSize.wide]: "56px", [flankSize.side]: "22px" },
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.025em",
    lineHeight: 0.95,
    whiteSpace: "nowrap",
  },
  sayLong: {
    fontSize: { default: "19px", [flankSize.wide]: "34px", [flankSize.side]: "16px" },
    lineHeight: 1.1,
    whiteSpace: "normal",
  },
  who: {
    position: { default: "relative", [flankSize.side]: "static" },
    display: "flex",
    alignItems: "center",
    gap: "7px",
    minInlineSize: 0,
    minBlockSize: "24px",
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: { default: "15px", [flankSize.wide]: "19px" },
    fontWeight: 600,
    textAlign: "start",
    cursor: "pointer",
    outlineColor: { default: null, ":focus-visible": "currentColor" },
    outlineOffset: "2px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
    // A phone held sideways has no picture to press: all of the head under
    // its bar is the key.
    "::after": {
      content: { default: null, [flankSize.side]: '""' },
      position: "absolute",
      insetBlock: "44px 0",
      insetInline: 0,
    },
  },
  name: {
    flexShrink: 0,
    maxInlineSize: "calc(100% - 21px)",
    minInlineSize: 0,
    overflow: "hidden",
    fontWeight: 850,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  // The picture says who commands; the name stands where there is no picture.
  co: {
    display: { default: "none", [flankSize.shorterNarrowLow]: "inline" },
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  struck: {
    textDecorationLine: "line-through",
  },
  out: {
    marginBlockStart: "6px",
    fontSize: "15px",
    fontWeight: 700,
  },
  // One height whatever it says, so nothing under it moves as it runs down.
  clock: {
    display: "flex",
    alignItems: "flex-end",
    blockSize: {
      default: "74px",
      [flankSize.wide]: "93px",
      [flankSize.short]: "61px",
      [flankSize.shorter]: "47px",
      [flankSize.side]: "47px",
    },
    marginBlockStart: { default: "10px", [flankSize.side]: "6px" },
    marginInlineStart: "-2px",
    fontSize: {
      default: "92px",
      [flankSize.wide]: "116px",
      [flankSize.short]: "76px",
      [flankSize.shorter]: "58px",
      [flankSize.side]: "58px",
    },
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    letterSpacing: "-0.01em",
    lineHeight: 0.8,
    whiteSpace: "nowrap",
  },
  clockOff: {
    blockSize: {
      default: "48px",
      [flankSize.wide]: "77px",
      [flankSize.shorter]: "39px",
      [flankSize.side]: "29px",
    },
    fontSize: {
      default: "60px",
      [flankSize.wide]: "96px",
      [flankSize.shorter]: "48px",
      [flankSize.side]: "36px",
    },
  },
  clockLong: {
    blockSize: {
      default: "45px",
      [flankSize.wide]: "74px",
      [flankSize.shorter]: "39px",
      [flankSize.side]: "34px",
    },
    fontSize: {
      default: "56px",
      [flankSize.wide]: "92px",
      [flankSize.shorter]: "48px",
      [flankSize.side]: "42px",
    },
  },
  clockLongOff: {
    blockSize: {
      default: "37px",
      [flankSize.wide]: "58px",
      [flankSize.side]: "26px",
    },
    fontSize: { default: "46px", [flankSize.wide]: "72px", [flankSize.side]: "32px" },
  },
  // Nearly out of time: the clock turns inside out.
  critical: {
    display: "inline-block",
    paddingBlock: "0.1em",
    paddingInline: "0.08em",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  // The funds and what the next turn adds to them.
  money: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: "4px 10px",
    flexShrink: 0,
  },
  figure: {
    fontSize: { default: "36px", [flankSize.wide]: "46px", [flankSize.side]: "24px" },
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.95,
    transformOrigin: "0 100%",
    animationName: { default: hit, [pageLayout.reducedMotionMedia]: "none" },
    animationDuration: "280ms",
    animationTimingFunction: "cubic-bezier(.2, .8, .2, 1)",
  },
  income: {
    fontSize: { default: "24px", [flankSize.wide]: "30px", [flankSize.side]: "17px" },
    fontWeight: 700,
  },
  // Yours to use: the block turns to ink and stands out from the ground.
  // Held sideways it gives way and scrolls, so the keys under it never leave.
  powerReady: {
    flexShrink: { default: 0, [flankSize.side]: 1 },
    minBlockSize: { default: null, [flankSize.side]: 0 },
    overflowY: { default: null, [flankSize.side]: "auto" },
    marginInline: BLEED,
    paddingBlock: { default: "10px 11px", [flankSize.side]: "7px" },
    paddingInline: EDGE,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  powerOn: {
    flexShrink: 0,
    marginInline: BLEED,
    paddingBlock: { default: "9px", [flankSize.side]: "5px" },
    paddingInline: EDGE,
    fontSize: { default: "18px", [flankSize.wide]: "26px", [flankSize.side]: "15px" },
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.01em",
    lineHeight: 1.15,
  },
  powerArmed: {
    outlineColor: awbrnVars.textOnInkStrong,
    outlineOffset: "-3px",
    outlineStyle: "solid",
    outlineWidth: "3px",
  },
  powerRoom: {
    flexShrink: 0,
    blockSize: "26px",
  },
  powerName: {
    marginBlockStart: "6px",
    fontSize: { default: "18px", [flankSize.wide]: "26px", [flankSize.side]: "15px" },
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.01em",
    lineHeight: 1.15,
  },
  note: {
    marginBlockStart: "3px",
    fontSize: { default: "12.5px", [flankSize.wide]: "15px" },
    fontWeight: 600,
    lineHeight: 1.3,
  },
  armText: {
    minInlineSize: 0,
    lineHeight: 1.1,
  },
  // In a small window there is room for it only once the power is chosen.
  effect: {
    display: { default: "block", [flankSize.shorter]: "none", [flankSize.side]: "none" },
    fontStretch: "100%",
    letterSpacing: 0,
  },
  arm: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacingVars["--spacing-2"],
    minBlockSize: "44px",
    marginBlockStart: "8px",
    marginInline: "-6px",
    paddingBlock: "6px",
    paddingInline: "8px",
    borderColor: awbrnVars.mark,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.ink800 },
      ":active": awbrnVars.ink800,
    },
    color: "inherit",
    fontFamily: "inherit",
    fontSize: { default: "18px", [flankSize.wide]: "26px", [flankSize.side]: "15px" },
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.01em",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "2px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  cancel: {
    marginBlockStart: "10px",
    inlineSize: "100%",
  },
  // The one part that gives way: what stands under the army at its head, and
  // its lists at its foot. It is cut short before it can cover the keys.
  rest: {
    flexGrow: 1,
    flexShrink: 1,
    gap: "10px",
    minBlockSize: 0,
    overflowY: "clip",
  },
  foot: {
    flexShrink: 0,
    gap: { default: "10px", [flankSize.side]: "6px" },
  },
  otherList: {
    display: "grid",
    flexShrink: 0,
    // On a phone held sideways, two to a row: a face and the funds.
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [flankSize.side]: "repeat(2, minmax(0, 1fr))",
    },
    gap: "2px",
    margin: 0,
    marginInline: BLEED,
    padding: 0,
    listStyle: "none",
  },
  other: {
    display: { default: "flex", [flankSize.side]: "grid" },
    // Held sideways: the face, and beside it the team's letter over the funds.
    gridTemplateColumns: "32px minmax(0, 1fr)",
    alignItems: "center",
    columnGap: "8px",
    inlineSize: "100%",
    blockSize: {
      default: "40px",
      [flankSize.short]: "32px",
      [flankSize.shorter]: "32px",
      [flankSize.side]: "44px",
      [pageLayout.coarseMedia]: "44px",
    },
    paddingBlock: 0,
    paddingInlineStart: 0,
    paddingInlineEnd: "10px",
    borderStyle: "none",
    fontFamily: "inherit",
    fontSize: "13px",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-2px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  otherFace: {
    alignSelf: "stretch",
    gridRow: "1 / 3",
    inlineSize: { default: "40px", [flankSize.side]: "32px" },
  },
  otherUnderTag: {
    gridColumn: "2",
    gridRow: "2",
  },
  otherAlone: {
    gridColumn: "2",
    gridRow: "1 / 3",
  },
  // Too narrow for a name held sideways: the face and the color stand for it.
  otherName: {
    display: { default: "inline", [flankSize.side]: "none" },
  },
  otherText: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minInlineSize: 0,
    lineHeight: 1.15,
  },
  otherFigure: {
    fontSize: "14px",
    fontStretch: "75%",
    fontWeight: 800,
  },
  otherClock: {
    display: { default: "inline", [flankSize.side]: "none" },
    fontSize: "20px",
    fontStretch: "62%",
    fontWeight: 900,
  },
});
