import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import {
  borderVars,
  colorVars,
  radiusVars,
  spacingVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { PortraitSprite } from "#/components/CoStamp.tsx";
import { getCoPortrait } from "#/components/co_portraits.ts";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { UiSprite } from "#/components/UiSprite.tsx";
import { getCoAbilities } from "#/co_abilities.ts";
import type { MatchArmy } from "#/matches/match_armies.ts";
import { teamFromId, teamLetter } from "#/matches/teams.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import type { ArmyFall } from "#/matches/components/army_falls.ts";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import {
  canActivatePower,
  readPowerMeter,
  type ActivatablePowerLevel,
} from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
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

/**
 * The CO power in stars: the stars that buy the power, a gap, then the rest
 * of the super power. Nothing until the engine reports it. `size` is a star's
 * where there is room for it.
 */
export function PowerStars({
  entry,
  gain,
  isShort = false,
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
      {portrait ? <PortraitSprite portrait={portrait} scale={scale} /> : null}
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

/** The army sheet an army opens wherever it stands. */
export function ArmySheet({
  isOpen,
  onOpenChange,
  power,
  view,
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  power?: PowerControl;
  view: ArmyView | null;
}) {
  // No army has been opened yet. Once one has, it stays while the sheet closes.
  if (view === null) return null;
  const entry = view.army.entry;
  const meter = readPowerMeter(entry);
  const figures = armyFigures(entry);

  return (
    <ModalSheet
      headStart={<ArmyFace entry={entry} />}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={view.isViewer ? `${view.army.name} (you)` : view.army.name}
      titleContent={
        view.army.userId ? (
          <PlayerLink
            onClick={() => onOpenChange(false)}
            userId={view.army.userId}
            xstyle={sheetStyles.nameLink}
          >
            {view.isViewer ? `${view.army.name} (you)` : view.army.name}
            <Icon icon={IconNext} size="sm" xstyle={sheetStyles.nameChevron} />
          </PlayerLink>
        ) : undefined
      }
    >
      <HStack as="span" xstyle={sheetStyles.who}>
        <FactionCrest
          factionCode={entry.displayFactionCode}
          onChange={view.onFactionChange}
          size={16}
        />
        {coName(entry)} · {entry.displayFactionName}
        {teamName(entry) ? ` · ${teamName(entry)}` : null}
        {entry.eliminated ? (
          <Text color="inherit" type="inherit" xstyle={sheetStyles.out}>
            {outMark(view.fall)}
            {view.fall?.reason ? ` · ${view.fall.reason}` : ""}
          </Text>
        ) : null}
      </HStack>
      {/* A meter or a figure the viewer is not told, as somebody watching a
          fogged match is told none, leaves no empty row in its place. */}
      {entry.activePower === undefined && meter ? (
        <HStack as="span" xstyle={sheetStyles.meterRow}>
          <PowerStars entry={entry} size={22} />
          <Text
            color="inherit"
            type="inherit"
            xstyle={[figureStyles.figure, sheetStyles.meterReadout]}
          >
            {formatStars(meter.charged)} / {meter.totalStars}
          </Text>
        </HStack>
      ) : null}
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
      {meter ? (
        <Stack as="span" xstyle={sheetStyles.powers}>
          {(["cop", "scop"] as const).map((level) => {
            const cost = level === "scop" ? meter.scop : meter.cop;
            if (cost === null) return null;
            const isReady = canActivatePower(entry, level);
            const canPress = isReady && power?.onActivate !== undefined;
            const name = powerName(entry, level);
            const isOn = entry.activePower === level;
            // Nothing can be activated while a power is on, so no tile counts down.
            const toGo =
              entry.activePower === undefined
                ? formatStars(cost.remaining / meter.starCharge)
                : null;
            return (
              <button
                aria-label={
                  canPress
                    ? activateLabel(entry, level)
                    : `${name}${isOn ? ": on" : isReady ? ": ready" : toGo === null ? "" : `: ${toGo} stars to go`}`
                }
                disabled={!canPress || power?.activating !== undefined}
                key={level}
                onClick={() => {
                  if (!canPress) return;
                  power?.onActivate?.(level);
                  onOpenChange(false);
                }}
                type="button"
                {...stylex.props(
                  sheetStyles.power,
                  isReady && sheetStyles.powerReady,
                  isOn && sheetStyles.powerOn,
                )}
              >
                <UiSprite name={level === "scop" ? "SuperPower.png" : "NormalPower.png"} />
                <Text color="inherit" type="inherit" xstyle={sheetStyles.powerName}>
                  {name}
                  {isOn ? (
                    <>
                      {" "}
                      <b {...stylex.props(sheetStyles.onWord)}>on</b>
                    </>
                  ) : isReady || toGo === null ? null : (
                    ` · ${toGo}`
                  )}
                </Text>
              </button>
            );
          })}
        </Stack>
      ) : null}
    </ModalSheet>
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
  // On the sheet's ink head: the name, a chevron, and a 44px target.
  nameLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1"],
    maxInlineSize: "100%",
    minBlockSize: "44px",
    color: {
      default: "inherit",
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.mark },
    },
    textDecorationColor: awbrnVars.mark,
    outlineColor: awbrnVars.mark,
  },
  nameChevron: {
    flexShrink: 0,
    color: awbrnVars.textOnInkSecondary,
  },
  who: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    paddingBlock: spacingVars["--spacing-3"],
    paddingInline: spacingVars["--spacing-4"],
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
    color: colorVars["--color-text-secondary"],
    fontSize: matchType.small,
  },
  out: {
    marginInlineStart: "auto",
    color: colorVars["--color-text-secondary"],
    fontWeight: 700,
  },
  meterRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacingVars["--spacing-3"],
    paddingBlock: `${awbrnVars.spacing3_5} ${spacingVars["--spacing-3"]}`,
    paddingInline: spacingVars["--spacing-4"],
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  meterReadout: {
    color: colorVars["--color-text-secondary"],
    fontSize: matchType.body,
    fontWeight: 600,
  },
  stats: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: spacingVars["--spacing-3"],
    margin: 0,
    paddingBlock: awbrnVars.spacing3_5,
    paddingInline: spacingVars["--spacing-4"],
  },
  statLabel: {
    color: colorVars["--color-text-secondary"],
    fontSize: matchType.label,
    fontWeight: 650,
  },
  statValue: {
    margin: 0,
    fontSize: "26px",
    fontStretch: "62%",
    fontWeight: 850,
    lineHeight: 1,
  },
  powers: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: spacingVars["--spacing-2"],
    paddingBlockEnd: spacingVars["--spacing-4"],
    paddingInline: spacingVars["--spacing-4"],
  },
  power: {
    display: "grid",
    justifyItems: "start",
    alignContent: "center",
    gap: spacingVars["--spacing-1"],
    minBlockSize: matchLayout.footHeight,
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-3"],
    borderColor: awbrnVars.ruleStrong,
    borderRadius: radiusVars["--radius-element"],
    borderStyle: "solid",
    borderWidth: borderVars["--border-width"],
    backgroundColor: awbrnVars.paperWell,
    color: colorVars["--color-text-secondary"],
    fontFamily: "inherit",
    textAlign: "start",
    cursor: {
      default: "pointer",
      ":disabled": "default",
    },
  },
  powerReady: {
    borderColor: awbrnVars.ink950,
    backgroundColor: awbrnVars.ink950,
    boxShadow: `inset 0 0 0 2px ${awbrnVars.mark}`,
    color: awbrnVars.textOnInkStrong,
  },
  powerOn: {
    borderColor: awbrnVars.ink900,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  onWord: {
    color: awbrnVars.textOnInkStrong,
    fontWeight: 750,
  },
  powerName: {
    fontSize: matchType.detail,
    fontWeight: 500,
  },
});
