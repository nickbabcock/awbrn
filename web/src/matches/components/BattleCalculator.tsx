import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Grid } from "@astryxdesign/core/Grid";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { shadowVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { CoFace } from "#/components/CoFace.tsx";
import {
  terrainSpriteStyle,
  terrainTileStyle,
  uiAtlasSpriteStyle,
  unitSpriteSize,
  unitSpriteStyle,
} from "#/components/game_sprites.ts";
import type { GameRunner } from "#/engine/game_runner.ts";
import { getCoAbilities } from "#/co_abilities.ts";
import {
  FULL_HEALTH_POINTS,
  HEALTH_BARS_MAX,
  barsToPoints,
  defaultTerrain,
  completeSide,
  engagementLabel,
  figuresUsed,
  formatFunds,
  fundsSpan,
  impossibleLabel,
  missingFigures,
  pointsToBars,
  retypeFighter,
  seatsFrom,
  sideFrom,
  span,
  terrainEntry,
  unitEntry,
  type CalculatorSide,
} from "./battle_calculator.ts";
import { SpritePicker, type SpritePickerOption } from "./SpritePicker.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { armyGround } from "#/ui/armyGround.ts";
import { Button } from "#/ui/Button.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconClose } from "#/ui/icons.tsx";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import type {
  BattleCatalog,
  BattleCalculatorError,
  BattleFighter,
  BattleReportWire,
  CatalogDomain,
  PlayerRosterSnapshot,
  Terrain,
  UnitKind,
} from "#/wasm/awbrn_wasm.js";

const PHONE = "@media (max-width: 559px)";
const SHORT = "@media (max-height: 799px)";

/**
 * The engagement a player is imagining, priced.
 *
 * The board already forecasts the attacks a unit can make right now. This is
 * the other half of the same question and the reason a player still opens
 * AWBW's calculator in a second tab: what an attack would cost if the unit were
 * built, if it stood somewhere else, if the tower were taken, if the power were
 * up. None of that is on the board, so none of it can be asked of the board.
 *
 * Weather is absent on purpose, and is not sent either. No commander in the
 * ruleset gates a firepower or defense rule on it, so the three settings score
 * the same exchange; offering the player a control would only invite them to
 * click all three and conclude the panel is broken.
 *
 * Every figure is AWVM's. The panel holds no formula, no table of costs and no
 * opinion about whether a trade is good; the numbers are what a player came for
 * and judging them is the thing they came to do.
 */

/** How the panel is drawn, following the input that opened it. */
export type BattleCalculatorPresentation = "board" | "sheet";

/**
 * When the board frame is too small to hold the panel, and the panel becomes a
 * sheet instead.
 *
 * Height is in the rule because the board is 3:2 and its width is capped by the
 * window's height, so a short window makes a short board however wide the
 * screen is. A panel taller than the frame it sits in is a panel whose last
 * line is cut in half, and a bottom sheet is a better answer than a scroll the
 * player did not ask for.
 */
export const BATTLE_CALCULATOR_SHEET_MEDIA = "(max-width: 1279px), (max-height: 899px)";

interface BattleCalculatorProps {
  /**
   * The sheet only: false while it leaves, so its exit plays. The parent keeps
   * it mounted that long (`useLeaving`). The window on the board cuts.
   */
  isOpen?: boolean;
  onDismiss: () => void;
  /** Hands the keyboard back to the board once the panel has closed. */
  onRestoreFocus: () => void;
  presentation: BattleCalculatorPresentation;
  /** The armies as the board currently has them. `null` seeds a blank sheet. */
  roster: PlayerRosterSnapshot | null;
  runner: GameRunner | null;
  /** Which seat the player occupies, when they occupy one. */
  viewerSlotIndex?: number | null;
}

/** What the panel opens on when no board has reported an army. */
const FALLBACK_UNIT: UnitKind = "infantry";
const FALLBACK_ATTACKER_FACTION = "os";
const FALLBACK_DEFENDER_FACTION = "bm";

/**
 * The picker value that means no commander at all.
 *
 * It is not a commander the ruleset has, so it cannot be one of its keys. The
 * combat algebra reads it as the neutral commander, which is a commander with
 * no rules rather than an army fighting without one.
 */
const NO_COMMANDER = "none";

const COIN = uiAtlasSpriteStyle("Coin.png");

export function BattleCalculator({
  isOpen = true,
  onDismiss,
  onRestoreFocus,
  presentation,
  roster,
  runner,
  viewerSlotIndex,
}: BattleCalculatorProps) {
  const [catalog, setCatalog] = useState<BattleCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const seats = useMemo(
    () => seatsFrom(roster, viewerSlotIndex ?? null),
    [roster, viewerSlotIndex],
  );

  const [attackerSide, setAttackerSide] = useState<CalculatorSide>(() => sideFrom(seats.attacker));
  const [defenderSide, setDefenderSide] = useState<CalculatorSide>(() => sideFrom(seats.defender));
  const [attacker, setAttacker] = useState<BattleFighter>(() => blankFighter());
  const [defender, setDefender] = useState<BattleFighter>(() => blankFighter());
  const [report, setReport] = useState<BattleReportWire | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);

  // Which seat each army is standing in. The board seats them once; the swap
  // key is the player asking the other half of the question — what this trade
  // costs when it is made against them instead of by them.
  const [isSwapped, setIsSwapped] = useState(false);
  const seatedAttackerFaction =
    seats.attacker?.displayFactionCode ?? seats.attacker?.factionCode ?? FALLBACK_ATTACKER_FACTION;
  const seatedDefenderFaction =
    seats.defender?.displayFactionCode ?? seats.defender?.factionCode ?? FALLBACK_DEFENDER_FACTION;
  const attackerFaction = isSwapped ? seatedDefenderFaction : seatedAttackerFaction;
  const defenderFaction = isSwapped ? seatedAttackerFaction : seatedDefenderFaction;

  useEffect(() => {
    if (!runner) return;
    let canceled = false;

    runner
      .loadBattleCatalog()
      .then((loaded) => {
        if (!canceled) setCatalog(loaded);
      })
      .catch((error: unknown) => {
        if (!canceled) {
          setCatalogError(error instanceof Error ? error.message : "The rules could not be read.");
        }
      });

    return () => {
      canceled = true;
    };
  }, [runner]);

  // Every edit is a new question, and the answer is one message to the worker
  // that already holds the engine. Requests are not debounced: the reducer
  // scores an engagement in microseconds, and a figure that lagged a keystroke
  // behind would be a figure a player could read and act on while it was still
  // describing the previous board.
  //
  // The defender is sent as a column of one. The wire scores a list because the
  // reducer does, and the panel asks about a single pairing.
  useEffect(() => {
    const attackerContext = completeSide(attackerSide);
    const defenderContext = completeSide(defenderSide);
    if (!runner || !attackerContext || !defenderContext) {
      setReport(null);
      setReportError(null);
      return;
    }
    let canceled = false;
    setReport(null);
    setReportError(null);

    runner
      .forecastBattle({
        attacker: attackerContext,
        attackingUnit: attacker,
        defender: defenderContext,
        defendingUnits: [defender],
      })
      .then((response) => {
        if (canceled) return;
        if (response.status === "failure") {
          setReport(null);
          setReportError(errorMessage(response.error));
          return;
        }
        setReport(response.report);
        setReportError(null);
      })
      .catch((error: unknown) => {
        if (canceled) return;
        setReport(null);
        setReportError(unexpectedErrorMessage(error, "The engagement could not be scored."));
      });

    return () => {
      canceled = true;
    };
  }, [attacker, attackerSide, defender, defenderSide, runner]);

  /**
   * Turn the engagement around.
   *
   * Both armies, both premises and both units change seats at once, because a
   * trade read from one side only is half an answer: a player who has just
   * been told an attack costs them 2,100 wants to know what the reply costs
   * before they commit to it. It is the reference calculator's one command
   * this panel did not have.
   */
  const swapSeats = useCallback(() => {
    setIsSwapped((previous) => !previous);
    setAttackerSide(defenderSide);
    setDefenderSide(attackerSide);
    setAttacker(defender);
    setDefender(attacker);
  }, [attacker, attackerSide, defender, defenderSide]);

  // The catalogs are the ruleset's and do not change while the panel is
  // open; only the colors the sprites are drawn in do. Building them once per
  // army rather than once per control is what keeps a keystroke in a treasury
  // field from rebuilding two hundred sprites.
  const attackerUnits = useMemo(
    () => unitOptionsFor(catalog, attackerFaction),
    [attackerFaction, catalog],
  );
  const defenderUnits = useMemo(
    () => unitOptionsFor(catalog, defenderFaction),
    [catalog, defenderFaction],
  );
  const terrains = useMemo(() => terrainOptionsFor(catalog), [catalog]);
  const commanders = useMemo(() => commanderOptionsFor(catalog), [catalog]);

  const kit: PanelKit = {
    attacker: {
      factionCode: attackerFaction,
      fighter: attacker,
      onFighterChange: setAttacker,
      onSideChange: setAttackerSide,
      role: "Attacker",
      side: attackerSide,
      units: attackerUnits,
    },
    catalog,
    commanders,
    defender: {
      factionCode: defenderFaction,
      fighter: defender,
      onFighterChange: setDefender,
      onSideChange: setDefenderSide,
      role: "Defender",
      side: defenderSide,
      units: defenderUnits,
    },
    failure: catalogError ?? reportError,
    isOpen,
    isSheet: presentation === "sheet",
    onDismiss,
    onRestoreFocus,
    onSwap: swapSeats,
    report,
    terrains,
  };

  return <DuelPanel kit={kit} />;
}

/** Everything the panel's parts need, gathered once. */
interface PanelKit {
  attacker: Seat;
  catalog: BattleCatalog | null;
  commanders: SpritePickerOption[];
  defender: Seat;
  failure: string | null;
  /** False while the sheet leaves. */
  isOpen: boolean;
  /** Whether the panel is a sheet on the viewport rather than a window on the board. */
  isSheet: boolean;
  onDismiss: () => void;
  onRestoreFocus: () => void;
  onSwap: () => void;
  report: BattleReportWire | null;
  terrains: SpritePickerOption[];
}

/** One army of the two, and what is imagined of it. */
interface Seat {
  factionCode: string;
  fighter: BattleFighter;
  onFighterChange: (fighter: BattleFighter) => void;
  onSideChange: (side: CalculatorSide) => void;
  role: "Attacker" | "Defender";
  side: CalculatorSide;
  units: SpritePickerOption[];
}

/** Two armies facing each other, each on its own ground, and what their fight comes to. */
function DuelPanel({ kit }: { kit: PanelKit }) {
  const row = kit.report?.rows?.[0];
  const result = row?.result;
  const attackerName = unitName(kit.catalog, kit.attacker.fighter.unit);
  const missing = [
    ...new Set([...missingFigures(kit.attacker.side), ...missingFigures(kit.defender.side)]),
  ];
  const targetName = row?.name ?? unitName(kit.catalog, kit.defender.fighter.unit);

  return (
    <PanelFrame kit={kit}>
      <Grid gap={0} xstyle={styles.halves}>
        <Half kit={kit} seat={kit.attacker} />
        <Half kit={kit} seat={kit.defender} />
        <button
          aria-label="Swap the two armies"
          onClick={kit.onSwap}
          type="button"
          {...stylex.props(styles.swap)}
        >
          <span aria-hidden="true">⇄</span>
        </button>
      </Grid>

      <Stack aria-live="polite" xstyle={styles.plate}>
        {kit.failure ? (
          <Text color="inherit" role="alert" type="inherit" xstyle={styles.words}>
            {kit.failure}
          </Text>
        ) : result ? (
          <>
            <VisuallyHidden>
              {engagementLabel(attackerName, targetName, kit.defender.fighter, result, undefined)}
            </VisuallyHidden>
            <span aria-hidden="true" {...stylex.props(styles.figures)}>
              <b {...stylex.props(styles.deal)}>{span(result.damage)}%</b>
              <span {...stylex.props(styles.funds)}>
                <Coin />
                {fundsSpan(result.valueDealt)}
              </span>
            </span>
            {result.destroys || result.mayDestroy ? (
              <b aria-hidden="true" {...stylex.props(styles.words)}>
                {result.destroys ? "Destroyed" : "Might be destroyed"}
              </b>
            ) : null}
            {result.destroys && !result.counter ? null : (
              <span aria-hidden="true" {...stylex.props(styles.figures, styles.figuresEnd)}>
                <span {...stylex.props(styles.takeWord)}>
                  {result.counterFirst ? "Take first" : "Take"}
                </span>
                <b {...stylex.props(styles.take)}>{result.counter ? span(result.counter) : "0"}</b>
                {result.valueTaken ? (
                  <span {...stylex.props(styles.funds)}>
                    <Coin />
                    {fundsSpan(result.valueTaken)}
                  </span>
                ) : null}
              </span>
            )}
          </>
        ) : missing.length > 0 ? (
          <Text color="inherit" type="inherit" xstyle={styles.words}>
            Enter their {missing.join(" and ")}
          </Text>
        ) : row ? (
          <Text color="inherit" type="inherit" xstyle={styles.words}>
            {impossibleLabel(row.impossible ?? "no-weapon")}
          </Text>
        ) : null}
      </Stack>
    </PanelFrame>
  );
}

/** What a value is in. Raw span: an inline atlas crop, which no Astryx component takes. */
function Coin() {
  return <span style={COIN ?? undefined} {...stylex.props(styles.coin)} />;
}

/** One army: its commander, their power, what they hold, and the unit that fights. */
function Half({ kit, seat }: { kit: PanelKit; seat: Seat }) {
  const { factionCode, fighter, onFighterChange, onSideChange, role, side } = seat;
  const isAttacker = role === "Attacker";
  const used = figuresUsed(side);
  const abilities = side.commander === undefined ? null : getCoAbilities(side.commander);
  const unit = unitEntry(kit.catalog?.units ?? [], fighter.unit);
  const ground = terrainEntry(kit.catalog?.terrains ?? [], fighter.terrain);

  return (
    <VStack
      aria-label={role}
      as="section"
      gap={0}
      xstyle={[armyGround.ground(factionCode), styles.half]}
    >
      <SpritePicker
        label={`${role} commander`}
        onChange={(value) =>
          onSideChange({
            ...side,
            commander: value as CalculatorSide["commander"],
            // The next commander may have no power at this level.
            power: undefined,
          })
        }
        options={kit.commanders}
        shape="commander"
        triggerArt={
          <CoArt coKey={side.commander} facing={isAttacker ? "right" : "left"} x="60%" y={14} />
        }
        triggerLabel={side.commander === undefined ? "No CO" : undefined}
        triggerXstyle={[styles.stage, styles.stageGround(factionColorVar(factionCode, "soft"))]}
        value={side.commander ?? NO_COMMANDER}
      />

      <Grid gap={2} xstyle={styles.fields}>
        {(["cop", "scop"] as const).map((level) => {
          const power = level === "cop" ? abilities?.power : abilities?.superPower;
          return power ? (
            <button
              aria-pressed={side.power === level}
              key={level}
              onClick={() =>
                onSideChange({ ...side, power: side.power === level ? undefined : level })
              }
              type="button"
              {...stylex.props(
                styles.power,
                side.power === level &&
                  styles.powerOn(
                    factionColorVar(factionCode, "accent"),
                    factionColorVar(factionCode, "on"),
                  ),
              )}
            >
              {power.name}
            </button>
          ) : null;
        })}

        <SpritePicker
          label={`${role} unit`}
          onChange={(value) => {
            const next = unitEntry(kit.catalog?.units ?? [], value as UnitKind);
            if (next) onFighterChange(retypeFighter(fighter, next));
          }}
          options={seat.units}
          shape="unit"
          triggerArt={<UnitSprite factionCode={factionCode} scale={2} unit={fighter.unit} />}
          triggerXstyle={styles.picker}
          value={fighter.unit}
        />
        <SpritePicker
          label={`${role} terrain`}
          onChange={(value) => onFighterChange({ ...fighter, terrain: value as Terrain })}
          options={kit.terrains}
          shape="terrain"
          triggerArt={
            ground ? (
              // Raw span: an inline atlas crop, which no Astryx component takes.
              <span
                aria-hidden="true"
                style={terrainTileStyle(ground.spriteIndex, 2)}
                {...stylex.props(styles.spriteArt)}
              />
            ) : null
          }
          triggerXstyle={styles.picker}
          value={fighter.terrain}
        />
        <Figure
          word="HP"
          label={`${role} health`}
          max={HEALTH_BARS_MAX}
          min={1}
          onChange={(value) => onFighterChange({ ...fighter, health: barsToPoints(value) })}
          value={pointsToBars(fighter.health)}
        />
        {/* What is left to fire decides which weapon does, so it is asked of
            every unit that carries any. */}
        {unit && unit.maxAmmo > 0 ? (
          <Figure
            word="Ammo"
            label={`${role} ammo`}
            max={unit.maxAmmo}
            onChange={(ammo) => onFighterChange({ ...fighter, ammo })}
            value={fighter.ammo ?? unit.maxAmmo}
          />
        ) : null}
        {used.funds ? (
          <Figure
            isWide
            label={`${role} funds`}
            onChange={(funds) => onSideChange({ ...side, funds })}
            step={1000}
            value={side.funds}
            word="Funds"
          />
        ) : null}
        {used.properties ? (
          <Figure
            label={`${role} properties, com towers included`}
            max={200}
            min={side.comTowers ?? 0}
            onChange={(properties) => onSideChange({ ...side, properties })}
            value={side.properties}
            word="Properties"
          />
        ) : null}
        <Figure
          label={`${role} com towers`}
          max={used.properties ? (side.properties ?? 200) : 200}
          onChange={(comTowers) => onSideChange({ ...side, comTowers })}
          value={side.comTowers}
          word="Towers"
        />
      </Grid>
    </VStack>
  );
}

/** A count beside its word. One not known yet is marked, and waits. */
function Figure({
  isWide = false,
  label,
  max,
  min = 0,
  onChange,
  step,
  value,
  word,
}: {
  isWide?: boolean;
  label: string;
  max?: number;
  min?: number;
  onChange: (value: number) => void;
  step?: number;
  value: number | undefined;
  word: string;
}) {
  return (
    <HStack as="span" xstyle={[styles.count, isWide && styles.wide]}>
      <Text aria-hidden="true" color="inherit" type="inherit" xstyle={styles.countWord}>
        {word}
      </Text>
      <NumberInput
        controlXstyle={[styles.figure, value === undefined && styles.figureMissing]}
        isLabelHidden
        isRequired={value === undefined}
        label={label}
        max={max}
        min={min}
        onChange={(next) => onChange(Math.min(Math.max(next ?? min, min), max ?? Infinity))}
        placeholder="?"
        step={step}
        value={value}
      />
    </HStack>
  );
}

/**
 * The shell, in whichever of the two shapes it was asked for. A window on the
 * board is no modal, so the map can be read beside it, and keeps the keyboard's
 * promises itself: Escape closes it, and the board takes the focus back.
 */
function PanelFrame({ children, kit }: { children: React.ReactNode; kit: PanelKit }) {
  useEffect(() => {
    document
      .querySelector<HTMLElement>(
        '[aria-label="Battle calculator"][data-autofocus], [aria-label="Battle calculator"] [data-autofocus]',
      )
      ?.focus();

    return () => {
      if (document.activeElement === null || document.activeElement === document.body) {
        kit.onRestoreFocus();
      }
    };
    // The restore runs once, when the panel goes away.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const panel = (
    <>
      {children}
      <Button
        clickAction={kit.onDismiss}
        icon={<IconClose height={20} width={20} />}
        isIconOnly
        label="Close"
        variant="ghost"
        xstyle={styles.close}
      />
    </>
  );

  if (kit.isSheet) {
    return (
      <BottomSheet
        height="auto"
        isOpen={kit.isOpen}
        label="Battle calculator"
        onOpenChange={(next) => {
          if (!next) kit.onDismiss();
        }}
        padding={0}
        purpose="form"
        xstyle={[styles.sheet, overlayMotion.sheet, !kit.isOpen && overlayMotion.sheetLeaving]}
      >
        {/* Without a target the focus falls to the first control, ring and all. */}
        <VStack data-autofocus gap={0} tabIndex={-1} xstyle={styles.sheetBody}>
          {panel}
        </VStack>
      </BottomSheet>
    );
  }

  return (
    <VStack
      aria-label="Battle calculator"
      data-autofocus
      gap={0}
      onKeyDown={(event) => {
        // An open picker owns Escape: it is in the top layer, and its trigger
        // says so.
        if (event.key !== "Escape") return;
        if (
          event.target instanceof Element &&
          event.target.closest('[popover], [aria-expanded="true"]')
        ) {
          return;
        }
        event.preventDefault();
        kit.onDismiss();
      }}
      role="dialog"
      tabIndex={-1}
      xstyle={styles.boardPanel}
    >
      {panel}
    </VStack>
  );
}

/** A unit in an army's colors, at a whole multiple of its own pixels. */
function UnitSprite({
  factionCode,
  scale,
  unit,
}: {
  factionCode: string;
  scale: 1 | 2;
  unit: UnitKind;
}) {
  const sprite = unitSpriteStyle(unit, factionCode, scale);
  if (!sprite) return null;

  return (
    <Stack
      aria-hidden="true"
      as="span"
      height={unitSpriteSize(scale).height}
      width={unitSpriteSize(scale).width}
      xstyle={styles.sprite}
    >
      {/* Raw span: an inline atlas crop. */}
      <span style={sprite} {...stylex.props(styles.spriteArt)} />
    </Stack>
  );
}

/**
 * What each picker may offer, built once per army rather than per control.
 *
 * The units are filed under where they travel, which is the division the
 * game's own build menus use and the one a player is already thinking in: a
 * question about a Battleship is never answered by scrolling past the Recon.
 */
function unitOptionsFor(catalog: BattleCatalog | null, factionCode: string): SpritePickerOption[] {
  return (
    [...(catalog?.units ?? [])]
      // The ruleset names its units in its own order, which is alphabetical and
      // puts an Anti-Air, a B-Copter and a Battleship in a row. Gathering each
      // domain is what makes the headings mean anything.
      .sort(
        (left, right) =>
          DOMAIN_ORDER.indexOf(left.domain) - DOMAIN_ORDER.indexOf(right.domain) ||
          left.name.localeCompare(right.name),
      )
      .map((unit) => ({
        value: unit.unit,
        label: unit.name,
        detail: formatFunds(unit.cost),
        art: <UnitSprite factionCode={factionCode} scale={2} unit={unit.unit} />,
        group: DOMAIN_NAMES[unit.domain],
      }))
  );
}

/** Where a unit travels, in the order the build menus ask for it. */
const DOMAIN_ORDER: CatalogDomain[] = ["ground", "air", "sea"];

const DOMAIN_NAMES: Record<CatalogDomain, string> = {
  ground: "Ground",
  air: "Air",
  sea: "Sea",
};

function terrainOptionsFor(catalog: BattleCatalog | null): SpritePickerOption[] {
  return (catalog?.terrains ?? []).map((terrain) => ({
    value: terrain.terrain,
    label: terrain.name,
    // The stars are the whole reason terrain is in this panel, so they are the
    // figure on the cell rather than a suffix on the name.
    detail: `${terrain.stars}★`,
    art: (
      // Raw span: an inline atlas crop, which no Astryx component takes.
      <span
        aria-hidden="true"
        style={terrainSpriteStyle(terrain.spriteIndex, 2)}
        {...stylex.props(styles.spriteArt)}
      />
    ),
  }));
}

/**
 * The commanders a player may pick, which is all of them and only them.
 *
 * "No CO" is not among them. It is a state a match can arrive in and the panel
 * still shows it when a board reports it, but it is not an answer to "who is
 * commanding": nobody weighing an attack wants to know what it would cost with
 * the commanders taken away, and offering it puts a cell that empties the
 * question in the middle of the twenty-nine that answer it.
 */
function commanderOptionsFor(catalog: BattleCatalog | null): SpritePickerOption[] {
  return (catalog?.commanders ?? []).map((entry) => ({
    value: entry.commander,
    label: entry.name,
    art: <CoFace coKey={entry.commander} isDecorative size="md" />,
  }));
}

function blankFighter(): BattleFighter {
  return {
    unit: FALLBACK_UNIT,
    health: FULL_HEALTH_POINTS,
    ammo: undefined,
    terrain: defaultTerrain("ground"),
  };
}

function errorMessage(error: BattleCalculatorError): string {
  const instruction = {
    health: "Check unit health.",
    properties: "Check the property count.",
    "com-towers": "Check the com tower count.",
    layout: "Check the engagement.",
  }[error.kind];
  return `${instruction} ${error.message}`;
}

function unexpectedErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function unitName(catalog: BattleCatalog | null, unit: UnitKind): string {
  return unitEntry(catalog?.units ?? [], unit)?.name ?? unit;
}

const styles = stylex.create({
  halves: {
    position: "relative",
    flex: "0 0 auto",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  },
  half: {
    minInlineSize: 0,
  },
  // The commander is the key that changes them, cropped by it.
  stage: {
    position: "relative",
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "flex-start",
    inlineSize: "100%",
    blockSize: { default: "168px", [SHORT]: "132px" },
    padding: spacingVars["--spacing-3"],
    borderStyle: "none",
    overflow: "hidden",
    fontSize: "17px",
    fontStretch: "112%",
    fontWeight: 900,
    textShadow: "0 0 3px rgb(0 0 0 / 0.8), 0 1px 0 rgb(0 0 0 / 0.8)",
  },
  stageGround: (color: string) => ({ backgroundColor: color }),
  fields: {
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    alignItems: "stretch",
    padding: spacingVars["--spacing-3"],
  },
  count: {
    display: "flex",
    alignItems: "center",
    paddingInlineStart: spacingVars["--spacing-2"],
    backgroundColor: awbrnVars.paperWell,
  },
  countWord: {
    flexShrink: 0,
    fontSize: "13px",
    fontWeight: 700,
  },
  wide: {
    gridColumn: "1 / -1",
  },
  power: {
    gridColumn: { default: null, [PHONE]: "1 / -1" },
    minBlockSize: "44px",
    paddingBlock: spacingVars["--spacing-1"],
    paddingInline: spacingVars["--spacing-2"],
    borderColor: awbrnVars.ruleStrong,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "14px",
    fontWeight: 800,
    lineHeight: 1.15,
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-6px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  powerOn: (ground: string, text: string) => ({
    borderColor: ground,
    backgroundColor: ground,
    color: text,
  }),
  picker: {
    gridColumn: { default: null, [PHONE]: "1 / -1" },
    inlineSize: "100%",
    blockSize: "48px",
    paddingInline: spacingVars["--spacing-2"],
    borderStyle: "none",
    backgroundColor: awbrnVars.paperWell,
    fontSize: "14px",
    fontWeight: 750,
  },
  figure: {
    blockSize: "44px",
    borderStyle: "none",
    backgroundColor: awbrnVars.paperWell,
    "--text-body-size": "24px",
    "--text-body-weight": 900,
    fontStretch: "66%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
  },
  figureMissing: {
    boxShadow: `inset 0 0 0 2px ${awbrnVars.mark}`,
  },
  swap: {
    position: "absolute",
    zIndex: 1,
    insetBlockStart: { default: "56px", [SHORT]: "44px" },
    insetInlineStart: "calc(50% - 22px)",
    display: "grid",
    placeItems: "center",
    inlineSize: "44px",
    blockSize: "44px",
    padding: 0,
    borderStyle: "none",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    fontSize: "22px",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-5px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  close: {
    position: "absolute",
    zIndex: 1,
    insetBlockStart: spacingVars["--spacing-1"],
    insetInlineEnd: spacingVars["--spacing-1"],
    inlineSize: "44px",
    blockSize: "44px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  // The forecast as the board's own plate says it.
  plate: {
    display: "flex",
    flexDirection: "row",
    flex: "0 0 auto",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacingVars["--spacing-3"],
    minBlockSize: "84px",
    paddingBlock: spacingVars["--spacing-3"],
    paddingInline: awbrnVars.spacing4_5,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  figures: {
    display: "grid",
    gap: "5px",
    lineHeight: 1,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  figuresEnd: {
    marginInlineStart: "auto",
    textAlign: "end",
  },
  deal: {
    fontSize: "44px",
    fontStretch: "62%",
    fontWeight: 900,
    lineHeight: 0.86,
  },
  take: {
    fontSize: "26px",
    fontStretch: "62%",
    fontWeight: 900,
    lineHeight: 0.9,
  },
  takeWord: {
    fontSize: "13px",
    fontWeight: 700,
  },
  coin: {
    display: "inline-block",
    marginInlineEnd: "4px",
    verticalAlign: "-3px",
  },
  funds: {
    color: awbrnVars.textOnInkSecondary,
    fontSize: "14px",
    fontWeight: 650,
  },
  words: {
    fontSize: "15px",
    fontWeight: 750,
  },
  // A window on the board, no wider than two armies need, so the map shows.
  boardPanel: {
    position: "absolute",
    insetBlockStart: spacingVars["--spacing-3"],
    insetInlineEnd: spacingVars["--spacing-3"],
    inlineSize: `min(600px, calc(100% - 2 * ${spacingVars["--spacing-3"]}))`,
    maxBlockSize: `calc(100% - 2 * ${spacingVars["--spacing-3"]})`,
    overflowX: "hidden",
    overflowY: "auto",
    outline: "none",
    boxShadow: shadowVars["--shadow-high"],
    color: awbrnVars.textOnInkStrong,
    zIndex: 3,
  },
  sheet: {
    // A phone's sheet takes the whole foot; a short desktop's stands on it.
    maxWidth: { default: "680px", [PHONE]: "100%" },
  },
  sheetBody: {
    position: "relative",
    minBlockSize: 0,
    outline: "none",
  },
  sprite: {
    position: "relative",
    display: "block",
    flex: "0 0 auto",
  },
  spriteArt: {
    display: "block",
    flex: "0 0 auto",
  },
});
