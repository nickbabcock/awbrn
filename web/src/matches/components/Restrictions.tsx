import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import type { CoTierList } from "#/co_tiers.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { seatBans, seatsAlike, type SeatBanLists } from "../co_bans.ts";
import { isDraftAlike } from "../ban_lists.ts";
import { slotsOn, teamLetter } from "../teams.ts";
import { unitLines, unitList, type UnitRules } from "../unit_rules.ts";
import { BanLines } from "./SeatBans.tsx";
import { CoRow, RuleWell, SeatsLabel, UnitRow } from "./UnitRules.tsx";

/**
 * What a match allows: a row for its commanders and one for its units, said
 * even when all are, and one for its Lab units where there may be any.
 */
export function Restrictions({
  commanderKey,
  factionCodes,
  hasLab = false,
  labKey,
  lists,
  teams,
  tierList,
  unitFactionCode,
  unitKey,
  units,
  viewerSlots,
  viewerTeam,
}: {
  /** The key that edits the commanders, where the reader may. */
  commanderKey?: ReactNode;
  /** Every seat's army, by slot index. */
  factionCodes: readonly string[];
  /** Whether the reader may still list Lab units, so an empty list is said too. */
  hasLab?: boolean;
  /** The key that edits the Lab units, where the reader may. */
  labKey?: ReactNode;
  lists: SeatBanLists;
  teams: readonly number[];
  tierList: CoTierList;
  /** The army the units are drawn in. */
  unitFactionCode: string;
  /** The key that edits the units, where the reader may. */
  unitKey?: ReactNode;
  units: UnitRules;
  viewerSlots: readonly number[];
  viewerTeam: number | null;
}) {
  const { bans, labUnits } = units;
  const isBansAlike = isDraftAlike(bans);
  const own = isBansAlike ? [] : unitLines(bans, teams);
  const bannedForAll = isBansAlike ? unitList([...bans.all, ...(bans.seats[0] ?? [])]) : bans.all;
  const isAlike = seatsAlike(lists, factionCodes.length);
  const shared = [...seatBans(lists, 0)];
  return (
    <VStack xstyle={styles.rows}>
      <Restriction editKey={commanderKey} label="Commanders">
        {!isAlike ? (
          <BanLines
            factionCodes={factionCodes}
            lists={lists}
            teams={teams}
            tierList={tierList}
            viewerSlots={viewerSlots}
            viewerTeam={viewerTeam}
          />
        ) : shared.length > 0 ? (
          <RuleWell>
            <CoRow coIds={shared} label="Banned" />
          </RuleWell>
        ) : null}
      </Restriction>
      <Restriction editKey={unitKey} label="Units">
        {bannedForAll.length + own.length > 0 ? (
          <RuleWell>
            {bannedForAll.length > 0 ? (
              <UnitRow
                factionCode={unitFactionCode}
                kinds={bannedForAll}
                label={isBansAlike ? "Banned" : "All"}
                name={isBansAlike ? "Banned" : "Banned, every seat"}
              />
            ) : null}
            {own.map(({ kinds, slots, team }) => {
              const isWholeSide = team !== null && slotsOn(teams, team).length === slots.length;
              const side = team === null ? "" : `Team ${teamLetter(team)}, `;
              const numbers = slots.map((slot) => slot + 1).join(", ");
              const isMine = slots.some((slot) => viewerSlots.includes(slot));
              return (
                <UnitRow
                  factionCode={factionCodes[slots[0]!] ?? unitFactionCode}
                  key={`${slots.join()}:${kinds.join()}`}
                  kinds={kinds}
                  label={
                    <SeatsLabel
                      factionCodes={factionCodes}
                      isWholeSide={isWholeSide}
                      slots={slots}
                      team={team}
                      viewerTeam={viewerTeam}
                    />
                  }
                  name={`Banned, ${side}${slots.length > 1 ? "seats" : "seat"} ${numbers}${isMine ? ", yours" : ""}`}
                />
              );
            })}
          </RuleWell>
        ) : null}
      </Restriction>
      {hasLab || labUnits.length > 0 ? (
        <Restriction editKey={labKey} empty="None" label="Lab only">
          {labUnits.length > 0 ? (
            <RuleWell>
              <UnitRow factionCode={unitFactionCode} isLab kinds={labUnits} name="Lab only" />
            </RuleWell>
          ) : null}
        </Restriction>
      ) : null}
    </VStack>
  );
}

/** One row: what it is about and its key, over what is restricted. */
function Restriction({
  children,
  editKey,
  empty = "All allowed",
  label,
}: {
  /** Null while everything is allowed. */
  children: ReactNode;
  editKey?: ReactNode;
  /** Said while there is nothing to show. */
  empty?: string;
  label: string;
}) {
  return (
    <VStack aria-label={label} role="group" xstyle={styles.row}>
      <HStack xstyle={styles.head}>
        <Text color="inherit" type="inherit" xstyle={styles.label}>
          {label}
        </Text>
        {children === null ? (
          <Text color="secondary" xstyle={styles.allowed}>
            {empty}
          </Text>
        ) : null}
        {editKey ? (
          <HStack as="span" xstyle={styles.key}>
            {editKey}
          </HStack>
        ) : null}
      </HStack>
      {children}
    </VStack>
  );
}

const styles = stylex.create({
  rows: {
    display: "grid",
    gap: "8px",
  },
  row: {
    display: "grid",
    gap: "6px",
  },
  head: {
    alignItems: "center",
    gap: "12px",
    minBlockSize: "36px",
  },
  label: {
    // The two rows' words line up.
    minInlineSize: "96px",
    fontSize: awbrnVars.text14,
    fontWeight: 650,
  },
  allowed: {
    fontSize: awbrnVars.text14,
  },
  key: {
    marginInlineStart: "auto",
  },
});
