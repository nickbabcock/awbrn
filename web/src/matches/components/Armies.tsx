import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { CoArt } from "#/components/CoArt.tsx";
import { PortraitSprite } from "#/components/CoFace.tsx";
import { DEFAULT_CO_PORTRAIT_KEY, getCoPortrait } from "#/components/co_portraits.ts";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getCoAbilities } from "#/co_abilities.ts";
import type { MatchArmy } from "#/matches/match_armies.ts";
import { teamFromId, teamLetter } from "#/matches/teams.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import type { ArmyFall } from "#/matches/components/army_falls.ts";
import { matchType } from "#/matches/components/matchLayout.stylex.ts";
import {
  canActivatePower,
  readPowerMeter,
  type ActivatablePowerLevel,
} from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { SheetArmy } from "#/ui/armyGround.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";

export interface ArmyClock {
  /** `6:42`, `5d 11h`. */
  value: string;
  /** What a screen reader hears. */
  label: string;
  /** The tooltip: the exact span left, or when the running clock runs out. */
  detail?: string;
  isRunning: boolean;
  pressure: "steady" | "low" | "critical";
}

/** One army, with what this screen knows about it beyond the engine's entry. */
export interface ArmyView {
  army: MatchArmy;
  isViewer: boolean;
  clock: ArmyClock | null;
  fall?: ArmyFall | null;
  /** Changes how this army is drawn (its depicted faction). */
  onFactionChange?: (factionId: number) => void;
  /**
   * The page will never read this army's state (a signed-out viewer, or
   * somebody watching a fogged match), so it holds no room for a meter or
   * figures that are not coming.
   */
  isRecordOnly?: boolean;
  /**
   * The army is drawn from the live match, so a power going on lands with
   * motion. Loading, a replay and a review only ever cut.
   */
  isLive?: boolean;
}

export interface PowerControl {
  activating: ActivatablePowerLevel | undefined;
  /** Set only for the viewer's army on the viewer's turn. */
  onActivate?: (level: ActivatablePowerLevel) => void;
}

export const formatFigure = (value: number | undefined) =>
  value === undefined ? "--" : value.toLocaleString("en-US");

/** `Out · Day 11`, or `Out` when the day is not known. */
export function outMark(fall: ArmyFall | null | undefined): string {
  return fall?.day == null ? "Out" : `Out · Day ${fall.day}`;
}

/** The CO, and the tag CO when the army has one. */
export function coName(entry: PlayerRosterEntry): string {
  const co = entry.coName ?? "No commander";
  return entry.tagCoName ? `${co} and ${entry.tagCoName}` : co;
}

/** `Team A`, or null outside a team game. */
export function teamName(entry: PlayerRosterEntry): string | null {
  const team = teamFromId(entry.team);
  return team === null ? null : `Team ${teamLetter(team)}`;
}

/** One star of a power, `fill` of it charged. */
function Star({
  fill,
  gain,
  gainColor,
  isReached,
  size,
}: {
  fill: number;
  /** How far an aimed attack is sure to bring it, from 0 to 1. */
  gain: number;
  gainColor: string;
  /** One of the stars of a power the attack is sure to fill. */
  isReached: boolean;
  size: number;
}) {
  return (
    <svg
      aria-hidden="true"
      height={size}
      viewBox="0 0 16 16"
      width={size}
      {...stylex.props(starStyles.star)}
    >
      {gain > fill ? (
        <path
          d={STAR}
          {...stylex.props(starStyles.gain(gainColor), starStyles.filled(`${(1 - gain) * 100}%`))}
        />
      ) : null}
      <path
        d={STAR}
        fill="none"
        strokeWidth={isReached ? 2.4 : 1.3}
        {...stylex.props(isReached ? starStyles.reached(gainColor) : starStyles.edge)}
      />
      {fill > 0 ? (
        <path
          d={STAR}
          fill="currentColor"
          {...stylex.props(fill < 1 && starStyles.filled(`${(1 - fill) * 100}%`))}
        />
      ) : null}
    </svg>
  );
}

const STAR = "M8 1l2.1 4.6 5 .6-3.7 3.4 1 5L8 12.1l-4.4 2.5 1-5L.9 6.2l5-.6z";

/** The CO power in stars, those of the power first. Nothing until the engine reports it. */
export function PowerStars({
  entry,
  gain,
  isShort = false,
  level,
  size,
}: {
  entry: PlayerRosterEntry;
  /**
   * The charge an aimed attack gives, whose sure part is drawn on the stars
   * in the army's color. What only some rolls give is left to the words.
   */
  gain?: { low: number };
  /** Only the stars of the first power, where there is no room for the rest. */
  isShort?: boolean;
  /** Only what this power costs, where each stands on its own row. */
  level?: ActivatablePowerLevel;
  size: number;
}) {
  const meter = readPowerMeter(entry);
  if (meter === null) return null;
  const copStars = meter.cop?.stars ?? 0;
  const total = Math.max(copStars, meter.scop?.stars ?? 0);
  const after = meter.charged + (entry.activePower ? 0 : (gain?.low ?? 0) / meter.starCharge);
  const gainColor = factionColorVar(entry.displayFactionCode, "accent");
  const isFilled = (to: number) => gain !== undefined && meter.charged < to && after >= to;
  const stars = (from: number, to: number) => (
    <HStack as="span" xstyle={starStyles.group}>
      {Array.from({ length: to - from }, (_, index) => (
        <Star
          fill={Math.min(Math.max(meter.charged - from - index, 0), 1)}
          gain={Math.min(Math.max(after - from - index, 0), 1)}
          gainColor={gainColor}
          isReached={isFilled(to)}
          key={from + index}
          size={size}
        />
      ))}
    </HStack>
  );
  if (level !== undefined) {
    const cost = meter[level]?.stars ?? 0;
    return (
      <HStack aria-label={`${cost} stars`} as="span" role="img" xstyle={starStyles.meter}>
        {stars(0, cost)}
      </HStack>
    );
  }
  return (
    <HStack
      as="span"
      aria-label="CO power"
      aria-valuemax={meter.totalStars}
      aria-valuemin={0}
      aria-valuenow={Math.round(meter.charged * 10) / 10}
      aria-valuetext={`${formatStars(meter.charged)}/${meter.totalStars} stars${meter.level === "charging" ? "" : ", power ready"}`}
      role="meter"
      xstyle={starStyles.meter}
    >
      {copStars > 0 ? stars(0, copStars) : null}
      {total > copStars && !(isShort && copStars > 0) ? stars(copStars, total) : null}
    </HStack>
  );
}

export function formatStars(charged: number): string {
  const truncated = Math.trunc(charged * 10) / 10;
  return truncated % 1 === 0 ? String(truncated) : truncated.toFixed(1);
}

/** A commander's face from the portrait sheet, on the army's color. */
export function ArmyFace({
  entry,
  scale = 1,
  xstyle,
}: {
  entry: PlayerRosterEntry;
  scale?: 1 | 2;
  xstyle?: stylex.StyleXStyles;
}) {
  const portrait = getCoPortrait(entry.coKey);
  return (
    <HStack
      aria-hidden="true"
      as="span"
      xstyle={[
        faceStyles.face,
        faceStyles.ground(factionColorVar(entry.displayFactionCode, "accent")),
        entry.eliminated && faceStyles.out,
        xstyle,
      ]}
    >
      {portrait?.key === DEFAULT_CO_PORTRAIT_KEY ? (
        // The "no CO" portrait is a red X, which reads as an army that is out.
        <FactionLogo factionCode={entry.displayFactionCode} isLabelHidden size={28 * scale} />
      ) : portrait ? (
        <PortraitSprite portrait={portrait} scale={scale} />
      ) : null}
    </HStack>
  );
}

/** Which power keys an army shows, strongest last. */
export function readyPowers(entry: PlayerRosterEntry): ActivatablePowerLevel[] {
  const levels: ActivatablePowerLevel[] = [];
  if (canActivatePower(entry, "cop")) levels.push("cop");
  if (canActivatePower(entry, "scop")) levels.push("scop");
  return levels;
}

export function coPower(entry: PlayerRosterEntry, level: ActivatablePowerLevel) {
  const abilities = entry.coKey ? getCoAbilities(entry.coKey) : null;
  return level === "scop" ? abilities?.superPower : abilities?.power;
}

export function powerName(entry: PlayerRosterEntry, level: ActivatablePowerLevel): string {
  return coPower(entry, level)?.name ?? (level === "scop" ? "Super power" : "Power");
}

export function activateLabel(entry: PlayerRosterEntry, level: ActivatablePowerLevel): string {
  return `Activate ${level === "scop" ? "super power" : "CO power"}: ${powerName(entry, level)}`;
}

/** The figures an army is read by, leaving out what the engine has not reported. */
export function armyFigures(entry: PlayerRosterEntry): { label: string; value: string }[] {
  const { funds, income, unitCount, unitValue } = entry.stats;
  return [
    { label: "Funds", value: funds, sign: "" },
    { label: "Income", value: income, sign: "+" },
    { label: "Units", value: unitCount, sign: "" },
    { label: "Worth", value: unitValue, sign: "" },
  ].flatMap(({ label, sign, value }) =>
    value === undefined ? [] : [{ label, value: `${sign}${formatFigure(value)}` }],
  );
}

/* ---------------------------------------------------------------- army sheet */

/** The army sheet an army opens wherever it stands, on its own ground. */
export function ArmySheet({
  hasMoney,
  isOpen,
  onOpenChange,
  power,
  view,
}: {
  /** The funds and the income, where the screen has no room for them. */
  hasMoney: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  power?: PowerControl;
  view: ArmyView | null;
}) {
  // No army has been opened yet. Once one has, it stays while the sheet closes.
  if (view === null) return null;
  const entry = view.army.entry;
  const code = entry.displayFactionCode;
  const team = teamName(entry);
  const figures = armyFigures(entry).filter(
    ({ label }) => hasMoney || (label !== "Funds" && label !== "Income"),
  );

  return (
    <SheetArmy value={code}>
      <ModalSheet
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        title={view.army.name}
        titleContent={
          view.army.userId ? (
            <PlayerLink
              onClick={() => onOpenChange(false)}
              userId={view.army.userId}
              xstyle={sheetStyles.nameLink}
            >
              {view.army.name}
              <Icon icon={IconNext} size="sm" />
            </PlayerLink>
          ) : undefined
        }
      >
        <Stack xstyle={[sheetStyles.who, sheetStyles.stand(factionColorVar(code, "soft"))]}>
          <CoArt coKey={entry.coKey} facing="left" isOut={entry.eliminated} x="76%" y={14} />
          <b {...stylex.props(sheetStyles.co)}>{coName(entry)}</b>
          {team || entry.eliminated ? (
            <Text color="inherit" type="inherit" xstyle={sheetStyles.state}>
              {[
                team,
                entry.eliminated ? outMark(view.fall) : null,
                entry.eliminated ? view.fall?.reason : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
          {/* What the viewer is not told, as somebody watching a fogged match
              is told none, leaves no empty row in its place. */}
          {figures.length > 0 ? (
            <dl {...stylex.props(sheetStyles.stats)}>
              {figures.map(({ label, value }) => (
                <Stack as="span" key={label}>
                  <dt {...stylex.props(sheetStyles.statLabel)}>{label}</dt>
                  <dd {...stylex.props(figureStyles.figure, sheetStyles.statValue)}>{value}</dd>
                </Stack>
              ))}
            </dl>
          ) : null}
          <FactionCrest
            factionCode={code}
            keyWord="Change"
            onChange={view.onFactionChange}
            size={16}
          />
        </Stack>
        {readPowerMeter(entry) === null ? null : (
          <VStack gap={0} xstyle={sheetStyles.powers}>
            {(["cop", "scop"] as const).map((level) => (
              <PowerRow
                entry={entry}
                key={level}
                level={level}
                onPress={
                  power?.onActivate &&
                  power.activating === undefined &&
                  canActivatePower(entry, level)
                    ? () => {
                        power.onActivate?.(level);
                        onOpenChange(false);
                      }
                    : undefined
                }
              />
            ))}
          </VStack>
        )}
      </ModalSheet>
    </SheetArmy>
  );
}

/** One power: what it costs in stars, as far as they are charged, its name and what it does. */
function PowerRow({
  entry,
  level,
  onPress,
}: {
  entry: PlayerRosterEntry;
  level: ActivatablePowerLevel;
  onPress?: () => void;
}) {
  const cost = readPowerMeter(entry)?.[level];
  if (!cost) return null;
  const code = entry.displayFactionCode;
  const isOn = entry.activePower === level;
  const words = (
    <>
      <PowerStars entry={entry} level={level} size={20} />
      <b {...stylex.props(sheetStyles.powerName)}>{powerName(entry, level)}</b>
      {isOn ? <VisuallyHidden> in effect</VisuallyHidden> : null}
      <span {...stylex.props(sheetStyles.powerEffect)}>{coPower(entry, level)?.effect}</span>
    </>
  );
  return onPress ? (
    <button
      aria-label={activateLabel(entry, level)}
      onClick={onPress}
      type="button"
      {...stylex.props(sheetStyles.power, sheetStyles.powerReady)}
    >
      {words}
    </button>
  ) : (
    <Stack
      xstyle={[
        sheetStyles.power,
        isOn && sheetStyles.powerOn(factionColorVar(code, "accent"), factionColorVar(code, "on")),
      ]}
    >
      {words}
    </Stack>
  );
}

const starStyles = stylex.create({
  // A row narrower than its stars draws them smaller.
  meter: {
    display: "inline-flex",
    maxInlineSize: "100%",
    minInlineSize: 0,
    gap: spacingVars["--spacing-1-5"],
  },
  star: {
    flexShrink: 1,
    minInlineSize: 0,
    blockSize: "auto",
  },
  group: {
    display: "inline-flex",
    minInlineSize: 0,
    gap: "1px",
  },
  edge: {
    opacity: 0.8,
    stroke: "currentColor",
  },
  gain: (color: string) => ({
    fill: color,
  }),
  reached: (color: string) => ({
    stroke: color,
  }),
  filled: (right: string) => ({
    clipPath: `inset(0 ${right} 0 0)`,
  }),
});

const faceStyles = stylex.create({
  face: {
    display: "inline-grid",
    flexShrink: 0,
    placeItems: "center",
    overflow: "hidden",
  },
  ground: (color: string) => ({
    backgroundColor: color,
  }),
  out: {
    filter: "grayscale(1)",
    opacity: 0.6,
  },
});

const sheetStyles = stylex.create({
  // The name, a chevron, and a 44px target.
  nameLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1"],
    maxInlineSize: "100%",
    minBlockSize: "44px",
    color: "inherit",
    textDecorationColor: "currentColor",
    outlineColor: "currentColor",
  },
  // The commander stands at the end; what is said of them keeps clear.
  who: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: spacingVars["--spacing-2"],
    minBlockSize: "210px",
    overflow: "hidden",
    paddingBlock: awbrnVars.spacing4_5,
    paddingInlineStart: awbrnVars.spacing4_5,
    paddingInlineEnd: "48%",
  },
  stand: (ground: string) => ({ backgroundColor: ground }),
  co: {
    fontSize: "20px",
    fontStretch: "112%",
    fontWeight: 900,
    lineHeight: 1.1,
  },
  state: {
    fontSize: matchType.small,
    fontWeight: 700,
  },
  stats: {
    display: "grid",
    gridTemplateColumns: "auto auto",
    gap: `${spacingVars["--spacing-3"]} ${spacingVars["--spacing-5"]}`,
    margin: 0,
    marginBlockEnd: "auto",
  },
  statLabel: {
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.label,
    fontWeight: 650,
  },
  statValue: {
    margin: 0,
    fontSize: "30px",
    fontStretch: "62%",
    fontWeight: 900,
    lineHeight: 1,
  },
  powers: {
    paddingBlock: spacingVars["--spacing-2"],
  },
  power: {
    display: "grid",
    justifyItems: "start",
    gap: spacingVars["--spacing-1"],
    inlineSize: "100%",
    paddingBlock: spacingVars["--spacing-3"],
    paddingInline: awbrnVars.spacing4_5,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    textAlign: "start",
  },
  powerReady: {
    backgroundColor: awbrnVars.ink900,
    boxShadow: `inset 0 0 0 2px ${awbrnVars.mark}`,
    color: awbrnVars.textOnInkStrong,
    cursor: "pointer",
    outlineColor: awbrnVars.mark,
    outlineOffset: "-6px",
  },
  powerOn: (ground: string, text: string) => ({
    backgroundColor: ground,
    color: text,
  }),
  powerName: {
    fontSize: "18px",
    fontStretch: "112%",
    fontWeight: 900,
    lineHeight: 1.15,
  },
  powerEffect: {
    fontSize: matchType.detail,
    fontWeight: 600,
    lineHeight: 1.35,
  },
});
