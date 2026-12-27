import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import type { CoTierList } from "#/co_tiers.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { seatBans, seatsAlike, type SeatBanLists } from "../co_bans.ts";
import type { UnitRules } from "../unit_rules.ts";
import { BanLines } from "./SeatBans.tsx";
import { CoRow, RuleWell, UnitRow } from "./UnitRules.tsx";

/** What a match allows: a row for its commanders and one for its units, said even when all are. */
export function Restrictions({
  commanderKey,
  factionCodes,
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
  const { labUnits, unitBans } = units;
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
        {unitBans.length + labUnits.length > 0 ? (
          <RuleWell>
            {unitBans.length > 0 ? (
              <UnitRow factionCode={unitFactionCode} kinds={unitBans} label="Banned" />
            ) : null}
            {labUnits.length > 0 ? (
              <UnitRow factionCode={unitFactionCode} isLab kinds={labUnits} label="Lab only" />
            ) : null}
          </RuleWell>
        ) : null}
      </Restriction>
    </VStack>
  );
}

/** One row: what it is about and its key, over what is restricted. */
function Restriction({
  children,
  editKey,
  label,
}: {
  /** Null while everything is allowed. */
  children: ReactNode;
  editKey?: ReactNode;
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
            All allowed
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
