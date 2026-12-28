/*
 * The seats of a new match in turn order: yours, wherever you sit, and every
 * other seat left open or handed to the computer.
 */

import { Select } from "#/ui/Select.tsx";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getFactionById } from "#/factions.ts";
import { SeatFace } from "#/play/Opponents.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconArrowDown, IconArrowUp } from "#/ui/icons.tsx";
import { aiProfileDisplays } from "../ai_profiles.ts";
import type { AiProfileId } from "../schemas.ts";
import { moveSeat } from "../teams.ts";
import { TeamKey } from "./Teams.tsx";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

/** The value a row carries when nobody has been put in the seat. */
const OPEN = "open";

export interface RosterSeats {
  /** The seat the host takes in the lobby. */
  hostSlot: number;
  /** The opponent in each seat, by slot index. A slot with no entry is open. */
  aiSeats: ReadonlyMap<number, AiProfileId>;
}

export interface SeatRosterProps extends RosterSeats {
  /** Each seat's army, in turn order; its length is the number of seats. */
  factionIds: readonly number[];
  onChange: (seats: RosterSeats) => void;
  onHostArmyChange: (factionId: number) => void;
  /** Each seat's side, by slot index; null in a free-for-all. */
  teams: readonly number[] | null;
  onTeamChange: (teams: number[]) => void;
  /** The host's name, on their seat. */
  viewerName: string | null;
}

const seatOptions = [
  { value: OPEN, label: "Open" },
  ...aiProfileDisplays.map((profile) => ({
    value: profile.id,
    label: `${profile.label} CPU`,
  })),
];

export function SeatRoster({
  aiSeats,
  factionIds,
  hostSlot,
  onChange,
  onHostArmyChange,
  onTeamChange,
  teams,
  viewerName,
}: SeatRosterProps) {
  const factionCodes = factionIds.map((factionId) => getFactionById(factionId)?.code ?? "os");
  function setSeat(slotIndex: number, value: string): void {
    const next = new Map(aiSeats);
    if (value === OPEN) {
      next.delete(slotIndex);
    } else {
      next.set(slotIndex, value as AiProfileId);
    }
    onChange({ hostSlot, aiSeats: next });
  }

  // The host and whoever held the seat trade places; armies stay with seats.
  function moveHost(slotIndex: number): void {
    const next = new Map(aiSeats);
    const occupant = aiSeats.get(slotIndex);
    next.delete(slotIndex);
    if (occupant) next.set(hostSlot, occupant);
    onChange({ hostSlot: slotIndex, aiSeats: next });
  }

  return (
    <div aria-label="Seats, in turn order" role="group" className={css(styles.list)}>
      {factionIds.map((_, slotIndex) => {
        const factionCode = factionCodes[slotIndex]!;
        return (
          <div key={slotIndex} className={css(styles.row, teams && styles.rowTeams)}>
            <span className={css(styles.number)}>{slotIndex + 1}</span>
            <span className={css(styles.crest)}>
              {slotIndex === hostSlot ? (
                <FactionCrest factionCode={factionCode} onChange={onHostArmyChange} size={28} />
              ) : (
                <FactionLogo factionCode={factionCode} isLabelHidden size={28} />
              )}
            </span>
            {slotIndex === hostSlot ? (
              <span className={css(styles.who)}>
                {/* On a phone with team keys the crest key already shows the
                    army, so the empty face gives its room to the move keys. */}
                <span className={css({ display: "flex" }, teams && styles.phoneHidden)}>
                  <SeatFace
                    coId={null}
                    factionCode={factionCode}
                    isFullColor
                    label="Your commander is picked in the lobby"
                  />
                </span>
                <b>{viewerName ?? "You"}</b>
                {/* Signed out, the seat's name is already "You". */}
                {viewerName !== null ? <VisuallyHidden>(you)</VisuallyHidden> : null}
                {/* Turn order is the seat: these move the host through it. */}
                <span className={css(styles.move)}>
                  <Button
                    icon={<IconArrowUp />}
                    isDisabled={slotIndex === 0}
                    isIconOnly
                    label="Move earlier"
                    onClick={() => moveHost(slotIndex - 1)}
                    size="sm"
                    tooltip="Move earlier"
                    variant="ghost"
                  />
                  <Button
                    icon={<IconArrowDown />}
                    isDisabled={slotIndex === factionIds.length - 1}
                    isIconOnly
                    label="Move later"
                    onClick={() => moveHost(slotIndex + 1)}
                    size="sm"
                    tooltip="Move later"
                    variant="ghost"
                  />
                </span>
              </span>
            ) : (
              <Select
                isLabelHidden
                label={`Who holds seat ${slotIndex + 1}`}
                onChange={(value) => setSeat(slotIndex, value)}
                options={seatOptions}
                value={aiSeats.get(slotIndex) ?? OPEN}
                width="100%"
              />
            )}
            {teams ? (
              <TeamKey
                factionCodes={factionCodes}
                onChange={(team) => {
                  const next = moveSeat(teams, slotIndex, team);
                  if (next) onTeamChange(next);
                }}
                slotIndex={slotIndex}
                teams={teams}
                viewerTeam={teams[hostSlot] ?? null}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** A roster with nobody seated, which is what a new match starts as. */
export const NO_AI_SEATS: ReadonlyMap<number, AiProfileId> = new Map();

const styles = {
  list: css.raw({ display: "grid", gap: "2" }),
  row: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "16px auto minmax(0, 1fr)",
    alignItems: "center",
    gap: "3",
    minBlockSize: "44px",
  }),
  rowTeams: css.raw({ gridTemplateColumns: "16px auto minmax(0, 1fr) auto" }),
  phoneHidden: css.raw({ display: { base: "inline-flex", _phone: "none" } }),
  // One column for every row: a plain crest sits where the host's crest key
  // draws its own, inside the key's border and padding.
  crest: css.raw({
    display: "flex",
    inlineSize: "60px",
    paddingInlineStart: "[7px]",
    "&:has(button)": { paddingInlineStart: "0" },
  }),
  number: css.raw({ textStyle: "figure", color: "text.tertiary", fontSize: "13" }),
  move: css.raw({ display: "inline-flex", marginInlineStart: "auto" }),
  who: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    minInlineSize: "0",
    color: "text",
  }),
};
