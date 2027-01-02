import { CoArt } from "#/components/CoArt.tsx";
import { PortraitSprite } from "#/components/CoFace.tsx";
import { getCoPortrait } from "#/components/co_portraits.ts";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getCoAbilities } from "#/co_abilities.ts";
import type { MatchArmy } from "#/matches/match_armies.ts";
import { teamFromId, teamLetter } from "#/matches/teams.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import type { ArmyFall } from "#/matches/components/army_falls.ts";
import {
  canActivatePower,
  readPowerMeter,
  type ActivatablePowerLevel,
} from "#/replay/power_meter.ts";
import { STAR } from "#/play/star.ts";
import { SheetArmy } from "#/ui/army.ts";
import { IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { Stack, VisuallyHidden } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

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
}

export const formatFigure = (value: number) => value.toLocaleString("en-US");

/** An army's funds, or null where the viewer is not told them. */
export function fundsOf({ army, isRecordOnly }: ArmyView): string | null {
  const { funds } = army.entry.stats;
  return isRecordOnly || funds === undefined ? null : formatFigure(funds);
}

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

/** How much of a star to draw filled. Until it is full, its last point stays plainly empty. */
const drawn = (charged: number) => (charged < 1 ? charged * 0.7 : 1);

/** One star of a power, `fill` of it charged. */
function Star({
  fill,
  gain,
  isReached,
  size,
}: {
  fill: number;
  /** How far an aimed attack is sure to bring it, from 0 to 1. */
  gain: number;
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
      className={css(starStyles.star)}
    >
      {gain > fill ? (
        <path
          d={STAR}
          className={css({ fill: "army.accent" })}
          style={{ clipPath: `inset(0 ${(1 - drawn(gain)) * 100}% 0 0)` }}
        />
      ) : null}
      <path
        d={STAR}
        fill="none"
        strokeWidth={isReached ? 2.4 : 1.3}
        className={css(isReached ? { stroke: "army.accent" } : starStyles.edge)}
      />
      {fill > 0 ? (
        <path
          d={STAR}
          fill="currentColor"
          style={{ clipPath: `inset(0 ${(1 - drawn(fill)) * 100}% 0 0)` }}
        />
      ) : null}
    </svg>
  );
}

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
  const isFilled = (to: number) => gain !== undefined && meter.charged < to && after >= to;
  const stars = (from: number, to: number) => (
    <span className={css(starStyles.group)}>
      {Array.from({ length: to - from }, (_, index) => (
        <Star
          fill={Math.min(Math.max(meter.charged - from - index, 0), 1)}
          gain={Math.min(Math.max(after - from - index, 0), 1)}
          isReached={isFilled(to)}
          key={from + index}
          size={size}
        />
      ))}
    </span>
  );
  if (level !== undefined) {
    const cost = meter[level]?.stars ?? 0;
    return (
      <span
        aria-label={`${cost} stars`}
        role="img"
        className={css({ display: "flex" }, starStyles.meter)}
      >
        {stars(0, cost)}
      </span>
    );
  }
  return (
    <span
      aria-label="CO power"
      aria-valuemax={meter.totalStars}
      aria-valuemin={0}
      aria-valuenow={Math.round(meter.charged * 10) / 10}
      aria-valuetext={`${formatStars(meter.charged)}/${meter.totalStars} stars${meter.level === "charging" ? "" : ", power ready"}`}
      role="meter"
      className={css({ display: "flex" }, starStyles.meter)}
    >
      {copStars > 0 ? stars(0, copStars) : null}
      {total > copStars && !(isShort && copStars > 0) ? stars(copStars, total) : null}
    </span>
  );
}

export function formatStars(charged: number): string {
  const truncated = Math.trunc(charged * 10) / 10;
  return truncated % 1 === 0 ? String(truncated) : truncated.toFixed(1);
}

/** A commander's face from the portrait sheet, on the army's color. */
export function ArmyFace({
  entry,
  css: cssProp,
}: {
  entry: PlayerRosterEntry;
  css?: SystemStyleObject;
}) {
  const portrait = getCoPortrait(entry.coKey);
  return (
    <span
      data-army={entry.displayFactionCode}
      aria-hidden="true"
      className={css(
        faceStyles.face,
        { backgroundColor: "army.accent" },
        entry.eliminated && faceStyles.out,
        cssProp,
      )}
    >
      {portrait ? (
        <PortraitSprite portrait={portrait} scale={1} />
      ) : (
        <FactionLogo factionCode={entry.displayFactionCode} isLabelHidden size={28} />
      )}
    </span>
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
    { label: "Value", value: unitValue, sign: "" },
  ].flatMap(({ label, sign, value }) =>
    value === undefined ? [] : [{ label, value: `${sign}${formatFigure(value)}` }],
  );
}

/* ---------------------------------------------------------------- army sheet */

/** The army sheet an army opens wherever it stands, on its own ground. */
export function ArmySheet({
  hasMoney,
  isOpen,
  onActivate,
  onOpenChange,
  view,
}: {
  /** The funds and the income, where the screen has no room for them. */
  hasMoney: boolean;
  isOpen: boolean;
  /** Set while this army's power is the viewer's to use. */
  onActivate?: (level: ActivatablePowerLevel) => void;
  onOpenChange: (isOpen: boolean) => void;
  view: ArmyView | null;
}) {
  // No army has been opened yet. Once one has, it stays while the sheet closes.
  if (view === null) return null;
  const entry = view.army.entry;
  const code = entry.displayFactionCode;
  const team = teamName(entry);
  const abilities = entry.coKey ? getCoAbilities(entry.coKey) : null;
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
              css={sheetStyles.nameLink}
            >
              {view.army.name}
              <IconNext size={16} />
            </PlayerLink>
          ) : undefined
        }
      >
        <div data-army={code} className={css(sheetStyles.who, { backgroundColor: "army.soft" })}>
          <CoArt coKey={entry.coKey} facing="left" isOut={entry.eliminated} x="76%" y={14} />
          <b className={css(sheetStyles.co)}>{coName(entry)}</b>
          {team || entry.eliminated ? (
            <span className={css(sheetStyles.state)}>
              {[
                team,
                entry.eliminated ? outMark(view.fall) : null,
                entry.eliminated ? view.fall?.reason : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : null}
          {/* What the viewer is not told, as somebody watching a fogged match
              is told none, leaves no empty row in its place. */}
          {figures.length > 0 ? (
            <dl className={css(sheetStyles.stats)}>
              {figures.map(({ label, value }) => (
                <Stack as="span" key={label}>
                  <dt className={css(sheetStyles.statLabel)}>{label}</dt>
                  <dd className={css(sheetStyles.statValue)}>{value}</dd>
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
        </div>
        {abilities === null ? null : (
          <div className={css(sheetStyles.day)}>
            <b className={css(sheetStyles.powerName)}>Every day</b>
            <span className={css(sheetStyles.powerEffect)}>{abilities.dayToDay ?? "None"}</span>
          </div>
        )}
        {readPowerMeter(entry) === null ? null : (
          <div className={css(sheetStyles.powers)}>
            {(["cop", "scop"] as const).map((level) => (
              <PowerRow
                entry={entry}
                key={level}
                level={level}
                onPress={
                  onActivate && canActivatePower(entry, level)
                    ? () => {
                        onActivate(level);
                        onOpenChange(false);
                      }
                    : undefined
                }
              />
            ))}
          </div>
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
      <b className={css(sheetStyles.powerName)}>{powerName(entry, level)}</b>
      {isOn ? <VisuallyHidden> in effect</VisuallyHidden> : null}
      <span className={css(sheetStyles.powerEffect)}>{coPower(entry, level)?.effect}</span>
    </>
  );
  return onPress ? (
    <button
      aria-label={activateLabel(entry, level)}
      onClick={onPress}
      type="button"
      className={css(sheetStyles.power, sheetStyles.powerReady)}
    >
      {words}
    </button>
  ) : (
    <div
      data-army={code}
      className={css(
        { display: "flex", flexDirection: "column" },
        sheetStyles.power,
        isOn && { backgroundColor: "army.accent", color: "army.on" },
      )}
    >
      {words}
    </div>
  );
}

const starStyles = {
  // A row narrower than its stars draws them smaller.
  meter: css.raw({ display: "inline-flex", maxInlineSize: "100%", minInlineSize: "0", gap: "1.5" }),
  star: css.raw({ flexShrink: "1", minInlineSize: "0", blockSize: "auto" }),
  group: css.raw({ display: "inline-flex", minInlineSize: "0", gap: "[1px]" }),
  edge: css.raw({ opacity: "0.8", stroke: "currentColor" }),
};

const faceStyles = {
  face: css.raw({
    display: "inline-grid",
    flexShrink: "0",
    placeItems: "center",
    overflow: "hidden",
  }),
  out: css.raw({ filter: "grayscale(1)", opacity: "0.6" }),
};

const sheetStyles = {
  // The name, a chevron, and a 44px target.
  nameLink: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "1",
    maxInlineSize: "100%",
    minBlockSize: "44px",
    color: { base: "inherit", _hover: "inherit" },
    textDecorationColor: "currentColor",
    outlineColor: "currentColor",
  }),
  // The commander stands at the end; what is said of them keeps clear.
  who: css.raw({
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "2",
    minBlockSize: "210px",
    overflow: "hidden",
    paddingBlock: "4.5",
    paddingInlineStart: "4.5",
    paddingInlineEnd: "[48%]",
  }),
  co: css.raw({ fontSize: "20", fontStretch: "112%", fontWeight: "900", lineHeight: "1.1" }),
  state: css.raw({ fontSize: "14", fontWeight: "700" }),
  stats: css.raw({
    display: "grid",
    gridTemplateColumns: "auto auto",
    gap: "[{spacing.3} {spacing.5}]",
    margin: "0",
    marginBlockEnd: "auto",
  }),
  statLabel: css.raw({ color: "text.secondary", fontSize: "12", fontWeight: "650" }),
  statValue: css.raw({
    textStyle: "figure",
    margin: "0",
    fontSize: "[30px]",
    fontStretch: "62%",
    fontWeight: "900",
    lineHeight: "1",
  }),
  day: css.raw({ display: "grid", gap: "1", paddingBlock: "[20px 0]", paddingInline: "4.5" }),
  powers: css.raw({ display: "flex", flexDirection: "column", gap: "0", paddingBlock: "2" }),
  power: css.raw({
    display: "grid",
    justifyItems: "start",
    gap: "1",
    inlineSize: "100%",
    paddingBlock: "3",
    paddingInline: "4.5",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    textAlign: "start",
  }),
  powerReady: css.raw({
    backgroundColor: "ink.900",
    boxShadow: "inset 0 0 0 2px {colors.mark}",
    color: "text",
    cursor: "pointer",
    outlineColor: "mark",
    outlineOffset: "-6px",
  }),
  powerName: css.raw({
    fontSize: "18",
    fontStretch: "112%",
    fontWeight: "900",
    lineHeight: "1.15",
  }),
  powerEffect: css.raw({ fontSize: "13.5", fontWeight: "600", lineHeight: "1.35" }),
};
