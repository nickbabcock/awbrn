import { InfoTip } from "#/ui/InfoTip.tsx";
import { Switch } from "#/ui/Switch.tsx";
import { useGameStore } from "#/engine/store.ts";
import { readPowerMeter } from "#/replay/power_meter.ts";
import type { PlayerRosterEntry, PreviewedAreaStrike, StruckUnit } from "#/wasm/awbrn_wasm.js";
import { missileVars } from "./missileColors.ts";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

/** The name of each Covering Fire missile, by its aim, in the board's own badge colors. */
const STRIKE_POLICIES = {
  "infantry-hp": { label: "Infantry missile", swatch: "infantry" },
  "unit-value": { label: "Funds missile", swatch: "funds" },
  "unit-hp": { label: "HP missile", swatch: "hp" },
} as const;

/** Where the previewed army's missiles land, and what each does. */
export function PlannerMissiles({
  isAfterStrikes,
  onAfterStrikes,
}: {
  isAfterStrikes: boolean;
  onAfterStrikes: (isOn: boolean) => void;
}) {
  const areaStrikes = useGameStore((state) => state.areaStrikes);
  const roster = useGameStore((state) => state.playerRoster);
  const armyOf = (playerId: number | undefined) =>
    roster?.players.find((player) => player.playerId === playerId);
  const army = armyOf(areaStrikes?.playerId);
  if (areaStrikes == null || army === undefined) return null;
  const name = army.displayFactionName;
  const isTheirTurn = roster?.activePlayerId === army.playerId;
  if (areaStrikes.strikes.length === 0) {
    return isTheirTurn && army.activePower !== undefined ? (
      <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
        {name}&apos;s power is on, so it has no missiles to fire this turn. The preview comes back
        on the next army&apos;s turn.
      </span>
    ) : null;
  }
  const isAlly = (unit: StruckUnit) =>
    unit.playerId === army.playerId ||
    (army.team !== undefined && armyOf(unit.playerId)?.team === army.team);
  return (
    <>
      <HStack align="center" gap="1">
        <Switch label="After strikes" onChange={onAfterStrikes} value={isAfterStrikes} />
        <InfoTip
          content="Each unit shows the HP it keeps after all the missiles."
          label="About After strikes"
        />
      </HStack>
      <Stack gap="2">
        <Stack gap="1">
          <HStack align="center" gap="1">
            <span className={css({ textStyle: "label", color: "text" })}>
              {name} missiles, in firing order
            </span>
            <InfoTip
              content="Each missile removes 3 HP from every unit within 2 tiles of its center, and leaves at least 0.1 HP."
              label="How missiles do damage"
            />
          </HStack>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            {isTheirTurn
              ? `Where the missiles land if ${name} starts the super power now.`
              : `Where the missiles would land if ${name} started the super power now. They aim again after each order, so plan this turn around them.`}
          </span>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            {superPowerCharge(army)}
          </span>
        </Stack>
        <ul className={css(styles.list)}>
          {areaStrikes.strikes.map((strike, index) => (
            <StrikeItem
              index={index}
              isAlly={isAlly}
              key={strike.policy}
              nameOf={(playerId) => armyOf(playerId)?.displayFactionName ?? ""}
              strike={strike}
            />
          ))}
        </ul>
      </Stack>
    </>
  );
}

/** How far an army's meter is from its super power, in words. */
function superPowerCharge(army: PlayerRosterEntry): string {
  const name = army.displayFactionName;
  if (army.activePower !== undefined) return `${name} has a power on now.`;
  const scop = readPowerMeter(army)?.scop;
  if (!scop) return `${name} has no super power.`;
  if (scop.remaining === 0) return `${name} has the charge for the super power.`;
  const stars = Math.ceil((scop.remaining / (scop.charge / scop.stars)) * 10) / 10;
  return `${name} needs ${stars} more stars for the super power.`;
}

function StrikeItem({
  index,
  isAlly,
  nameOf,
  strike,
}: {
  index: number;
  isAlly: (unit: StruckUnit) => boolean;
  nameOf: (playerId: number) => string;
  strike: PreviewedAreaStrike;
}) {
  const policy = STRIKE_POLICIES[strike.policy];
  const enemies = strike.units.filter((unit) => !isAlly(unit));
  const allies = strike.units.filter(isAlly);
  const hpLost = (units: StruckUnit[]) =>
    units.reduce((total, unit) => total + unit.hpBefore - unit.hpAfter, 0) / 10;

  return (
    <li className={css(styles.strike)}>
      <span aria-hidden="true" className={css(styles.strikeSwatch, styles[policy.swatch])}>
        {index + 1}
      </span>
      <div className={css({ minInlineSize: "0" })}>
        <span className={css({ textStyle: "body" })}>{`${index + 1}. ${policy.label}`}</span>
        <Stack gap="1">
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            Center ({strike.x}, {strike.y}) · {enemies.length} enemy units lose {hpLost(enemies)} HP
            · {allies.length} allied units lose {hpLost(allies)} HP
          </span>
          {strike.units.map((unit) => (
            <span
              className={css({ textStyle: "supporting", color: "text.secondary" })}
              key={`${unit.x},${unit.y}`}
            >
              {isAlly(unit) ? "Ally" : "Enemy"} {nameOf(unit.playerId)} {unit.unitName} at ({unit.x}
              , {unit.y}): {formatHp(unit.hpBefore)} → {formatHp(unit.hpAfter)} HP
            </span>
          ))}
        </Stack>
      </div>
    </li>
  );
}

/** Exact HP in tenths, as the visible HP that AWBW rounds it up to. */
function formatHp(exactHp: number): number {
  return Math.ceil(exactHp / 10);
}

const styles = {
  list: css.raw({ backgroundColor: "sheet" }),
  strike: css.raw({
    display: "flex",
    alignItems: "flex-start",
    gap: "2",
    padding: "2",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
  // The badge on the board: the number on dark ink, in a ring of the
  // missile's color.
  strikeSwatch: css.raw({
    display: "grid",
    placeItems: "center",
    inlineSize: "20px",
    blockSize: "20px",
    flexShrink: "0",
    borderWidth: "2px",
    borderStyle: "solid",
    backgroundColor: "ink.950",
    color: "text",
    fontSize: "12",
    fontWeight: "700",
    lineHeight: "1",
  }),
  infantry: css.raw({ borderColor: `[${missileVars.infantry}]` }),
  funds: css.raw({ borderColor: `[${missileVars.funds}]` }),
  hp: css.raw({
    borderColor: "text",
    outlineWidth: "1px",
    outlineStyle: "solid",
    outlineColor: "ink.950",
  }),
};
