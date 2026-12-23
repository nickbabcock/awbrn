import { Center } from "@astryxdesign/core/Center";
import { InfoTip } from "@astryxdesign/core/InfoTip";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import * as stylex from "@stylexjs/stylex";
import { useGameStore } from "#/engine/store.ts";
import { readPowerMeter } from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import type { PlayerRosterEntry, PreviewedAreaStrike, StruckUnit } from "#/wasm/awbrn_wasm.js";
import { missileVars } from "./missileColors.stylex.ts";

/**
 * The name of each Covering Fire missile, by its aim. The swatch copies the
 * badge on the board, so the colors are the board's missile colors and not
 * theme colors.
 */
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
      <Text type="supporting">
        {name}&apos;s power is on, so it has no missiles to fire this turn. The preview comes back
        on the next army&apos;s turn.
      </Text>
    ) : null;
  }
  const isAlly = (unit: StruckUnit) =>
    unit.playerId === army.playerId ||
    (army.team !== undefined && armyOf(unit.playerId)?.team === army.team);
  return (
    <>
      <Switch
        label="After strikes"
        labelTooltip="Each unit shows the HP it keeps after all the missiles."
        onChange={onAfterStrikes}
        size="sm"
        value={isAfterStrikes}
      />
      <List
        hasDividers
        header={
          <VStack gap={1}>
            <HStack align="center" gap={1}>
              <Text type="label">{name} missiles, in firing order</Text>
              <InfoTip
                content="Each missile removes 3 HP from every unit within 2 tiles of its center, and leaves at least 0.1 HP."
                label="How missiles do damage"
              />
            </HStack>
            <Text type="supporting">
              {isTheirTurn
                ? `Where the missiles land if ${name} starts the super power now.`
                : `Where the missiles would land if ${name} started the super power now. They aim again after each order, so plan this turn around them.`}
            </Text>
            <Text type="supporting">{superPowerCharge(army)}</Text>
          </VStack>
        }
      >
        {areaStrikes.strikes.map((strike, index) => (
          <StrikeItem
            index={index}
            isAlly={isAlly}
            key={strike.policy}
            nameOf={(playerId) => armyOf(playerId)?.displayFactionName ?? ""}
            strike={strike}
          />
        ))}
      </List>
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
    <ListItem
      description={
        <VStack gap={1}>
          <Text type="supporting">
            Center ({strike.x}, {strike.y}) · {enemies.length} enemy units lose {hpLost(enemies)} HP
            · {allies.length} allied units lose {hpLost(allies)} HP
          </Text>
          {strike.units.map((unit) => (
            <Text key={`${unit.x},${unit.y}`} type="supporting">
              {isAlly(unit) ? "Ally" : "Enemy"} {nameOf(unit.playerId)} {unit.unitName} at ({unit.x}
              , {unit.y}): {formatHp(unit.hpBefore)} → {formatHp(unit.hpAfter)} HP
            </Text>
          ))}
        </VStack>
      }
      label={`${index + 1}. ${policy.label}`}
      startContent={
        <Center
          aria-hidden
          height={20}
          isInline
          width={20}
          xstyle={[styles.strikeSwatch, styles[policy.swatch]]}
        >
          <Text color="inherit" size="sm" type="inherit" weight="bold">
            {String(index + 1)}
          </Text>
        </Center>
      }
    />
  );
}

/** Exact HP in tenths, as the visible HP that AWBW rounds it up to. */
function formatHp(exactHp: number): number {
  return Math.ceil(exactHp / 10);
}

const styles = stylex.create({
  // The badge on the board: the number on dark ink, in a ring of the
  // missile's color.
  strikeSwatch: {
    flexShrink: 0,
    borderWidth: 2,
    borderStyle: "solid",
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInkStrong,
    lineHeight: 1,
  },
  infantry: {
    borderColor: missileVars.infantry,
  },
  funds: {
    borderColor: missileVars.funds,
  },
  hp: {
    borderColor: awbrnVars.textOnInkStrong,
    outlineWidth: 1,
    outlineStyle: "solid",
    outlineColor: awbrnVars.ink950,
  },
});
