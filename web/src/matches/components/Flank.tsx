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
  armyFigures,
  coName,
  coPower,
  formatFigure,
  outMark,
  powerName,
  PowerStars,
  readyPowers,
  type ArmyClock,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { FillStar, shortWords } from "#/matches/components/AttackForecast.tsx";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { Kbd, OutlineKey } from "#/matches/components/MatchKeys.tsx";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { teamFromId } from "#/matches/teams.ts";
import { powerReach, readPowerMeter, type ActivatablePowerLevel } from "#/replay/power_meter.ts";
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
 * One army's side of the match screen, in its own colors from the top of the
 * window to the bottom: the commander, the clock, what the army holds and its
 * power. The side whose turn it is wears the full color at its head.
 *
 * `children` stand under the army, and `foot` holds the keys at the bottom,
 * which never move.
 */
export function ArmyFlank({
  children,
  foot,
  gain,
  head,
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
  const figures = view.isRecordOnly ? [] : armyFigures(entry);
  const big = isTimed ? null : figures.find(({ label }) => label === "Funds");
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
          tabIndex={-1}
          type="button"
          {...stylex.props(styles.stand)}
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
          aria-label={`${army.name}${view.isViewer ? " (you)" : ""}, ${coName(entry)}: open army details`}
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
            {outMark(fall)}
            {fall?.reason ? <span {...stylex.props(styles.outReason)}>{fall.reason}</span> : null}
          </Text>
        ) : isTimed ? (
          <BigClock clock={clock} isOn={isOn} />
        ) : big ? (
          <Text
            color="inherit"
            type="inherit"
            xstyle={[styles.clock, isOn ? styles.clockLong : styles.clockOff]}
          >
            <VisuallyHidden>Funds: </VisuallyHidden>
            {big.value}
          </Text>
        ) : null}
      </VStack>
      {figures.length === 0 ? null : (
        <dl {...stylex.props(styles.figures)}>
          {figures.map(({ label, value }) =>
            label === big?.label ? null : (
              <Stack as="span" key={label} xstyle={label === "Funds" ? null : styles.notFunds}>
                <dt {...stylex.props(styles.label)}>{label}</dt>
                <dd key={value} {...stylex.props(styles.figure)}>
                  {value}
                </dd>
              </Stack>
            ),
          )}
        </dl>
      )}
      {view.isRecordOnly || entry.eliminated ? null : (
        <PowerBlock entry={entry} gain={gain} isQuiet={side === "far"} power={power} />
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

/** The near side's head: the way back, the day and where. */
export function PlaceHead({
  back,
  day,
  place,
}: {
  back: ReactNode;
  day: number | null;
  place: string;
}) {
  return (
    <>
      {back}
      <Stack as="span" xstyle={styles.where}>
        {day === null ? null : <b {...stylex.props(styles.day)}>Day {day}</b>}
        <span {...stylex.props(styles.place)}>{place}</span>
      </Stack>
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
 * The power: its stars, its name, and how far off it is. A ready one is a key
 * that arms it, which says what it does before anything is spent.
 */
function PowerBlock({
  entry,
  gain,
  isQuiet,
  power,
}: {
  entry: PlayerRosterEntry;
  gain?: ChargeGain;
  /** Across the board: the stars alone, unless a power is on. */
  isQuiet: boolean;
  power?: PowerArming;
}) {
  const meter = readPowerMeter(entry);
  if (meter === null) return <Stack aria-hidden="true" xstyle={styles.powerRoom} />;
  const active = entry.activePower;
  const ready = power ? readyPowers(entry) : [];
  const armed = power?.armed ?? null;
  const next = powerReach(entry, gain ?? { low: 0, high: 0 });
  const held = readyPowers(entry).at(-1);

  return (
    <VStack
      gap={0}
      xstyle={[styles.power, isQuiet && styles.powerQuiet, armed !== null && styles.powerArmed]}
    >
      <PowerStars entry={entry} gain={gain} size={isQuiet ? 23 : 26} />
      {active !== undefined ? (
        <>
          <b {...stylex.props(styles.powerName)}>{powerName(entry, active)}</b>
          <Text color="inherit" type="inherit" xstyle={styles.note}>
            In effect
          </Text>
        </>
      ) : armed !== null ? (
        <>
          <b {...stylex.props(styles.powerName)}>{powerName(entry, armed)}</b>
          <Text color="inherit" type="inherit" xstyle={styles.note}>
            {coPower(entry, armed)?.effect}
          </Text>
          <OutlineKey
            label="Cancel"
            onPress={power?.onCancel ?? (() => {})}
            xstyle={styles.cancel}
          />
        </>
      ) : ready.length > 0 ? (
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
      ) : held !== undefined ? (
        // Somebody else's, or yours off your turn: a fact, not a key.
        <Text color="inherit" type="inherit" xstyle={styles.ready}>
          {powerName(entry, held)} ready
        </Text>
      ) : isQuiet || next === null ? null : (
        <>
          <b {...stylex.props(styles.powerName)}>{powerName(entry, next.level)}</b>
          <Text color="inherit" type="inherit" xstyle={styles.note}>
            {next.fills === "no" ? (
              `${shortWords(next)} ${gain ? "short after this" : "to go"}`
            ) : (
              <>
                <FillStar isMaybe={next.fills === "maybe"} />{" "}
                {next.fills === "maybe" ? "This attack might fill it" : "This attack fills it"}
              </>
            )}
          </Text>
        </>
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
    <VStack gap={0} xstyle={styles.others}>
      <h2 {...stylex.props(styles.label)}>Next up</h2>
      <ol {...stylex.props(styles.otherList)}>
        {views.map((view) => {
          const { army, clock, fall } = view;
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
                  xstyle={[styles.otherText, team === null ? null : styles.otherUnderTag]}
                >
                  <b
                    {...stylex.props(
                      styles.name,
                      entry.eliminated && styles.struck,
                      team !== null && styles.otherTagged,
                    )}
                  >
                    {army.name}
                  </b>
                  <span {...stylex.props(figureStyles.figure, styles.otherFigure)}>
                    {entry.eliminated
                      ? outMark(fall)
                      : funds === undefined
                        ? (entry.coName ?? "")
                        : formatFigure(funds)}
                  </span>
                </Stack>
                {team === null ? null : (
                  <TeamTag isDecorative isMine={team === viewerTeam} onInk size={18} team={team} />
                )}
                {clock && !entry.eliminated ? (
                  <span {...stylex.props(figureStyles.figure, styles.otherClock)}>
                    {clock.value}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ol>
    </VStack>
  );
}

/** An army named with its figures, for a cell that opens its sheet. */
export function otherLabel({ army, clock, fall }: ArmyView): string {
  const entry = army.entry;
  return [
    army.name,
    coName(entry),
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
    paddingBlockEnd: { default: "12px", [flankSize.wide]: "18px", [flankSize.side]: "10px" },
    clipPath: { default: HEAD_STEP, [flankSize.side]: "none" },
  },
  bar: {
    minBlockSize: { default: "48px", [flankSize.wide]: "56px", [flankSize.side]: "44px" },
    marginInline: BLEED,
    paddingInline: { default: "6px", [flankSize.wide]: "14px", [flankSize.side]: "2px" },
  },
  where: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minInlineSize: 0,
    paddingInlineStart: "4px",
    lineHeight: 1.15,
  },
  day: {
    fontSize: { default: "16px", [flankSize.wide]: "18px" },
    fontWeight: 900,
  },
  place: {
    overflow: "hidden",
    fontSize: { default: "12.5px", [flankSize.wide]: "14px" },
    fontWeight: 650,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  // In a short window with the width for it, at the head's end.
  stand: {
    position: { default: "relative", [flankSize.shorterRoomy]: "absolute" },
    insetBlock: { default: null, [flankSize.shorterRoomy]: "48px 0" },
    insetInlineEnd: { default: null, [flankSize.shorterRoomy]: 0 },
    inlineSize: { default: null, [flankSize.shorterRoomy]: "104px" },
    display: {
      default: "block",
      [flankSize.shorterNarrow]: "none",
      [flankSize.side]: "none",
    },
    flexShrink: 0,
    blockSize: {
      default: "150px",
      [flankSize.wide]: "190px",
      [flankSize.short]: "96px",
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
  co: {
    display: { default: "inline", [flankSize.side]: "none" },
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
  outReason: {
    display: "block",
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
  figures: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(2, minmax(0, 1fr))",
      [flankSize.side]: "minmax(0, 1fr)",
    },
    gap: { default: "9px 10px", [flankSize.wide]: "12px 20px" },
    flexShrink: 0,
    margin: 0,
  },
  notFunds: {
    display: { default: null, [flankSize.side]: "none" },
  },
  label: {
    margin: 0,
    fontSize: { default: "12px", [flankSize.wide]: "14px" },
    fontStretch: "100%",
    fontWeight: 650,
    letterSpacing: 0,
    lineHeight: 1.25,
  },
  figure: {
    margin: 0,
    fontSize: { default: "26px", [flankSize.wide]: "32px", [flankSize.side]: "22px" },
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.95,
    transformOrigin: "0 100%",
    animationName: { default: hit, [pageLayout.reducedMotionMedia]: "none" },
    animationDuration: "280ms",
    animationTimingFunction: "cubic-bezier(.2, .8, .2, 1)",
  },
  power: {
    flexShrink: 0,
    marginInline: BLEED,
    paddingBlock: { default: "10px 11px", [flankSize.side]: "7px" },
    paddingInline: EDGE,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  powerQuiet: {
    paddingBlock: 0,
    backgroundColor: "transparent",
    color: "inherit",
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
  ready: {
    marginBlockStart: "4px",
    fontSize: { default: "14px", [flankSize.wide]: "17px" },
    fontWeight: 800,
    lineHeight: 1.2,
  },
  armText: {
    minInlineSize: 0,
    lineHeight: 1.1,
  },
  effect: {
    display: "block",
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
  // its lists at its foot over the keys.
  rest: {
    flexGrow: 1,
    flexShrink: 1,
    gap: "10px",
    minBlockSize: 0,
  },
  foot: {
    flexShrink: 0,
    gap: { default: "10px", [flankSize.side]: "6px" },
  },
  others: {
    flexShrink: 0,
    gap: "5px",
  },
  otherList: {
    display: "grid",
    // On a phone held sideways, two to a row: a face, a name and the funds.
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
    // Held sideways: the face, and beside it the team's letter (or the name)
    // over the funds.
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
  otherTagged: {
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
