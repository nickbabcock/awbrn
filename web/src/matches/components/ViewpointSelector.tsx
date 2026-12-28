import { Select } from "#/ui/Select.tsx";
import type { MatchArmy } from "#/matches/match_armies.ts";
import type { ReplayViewpointChanged } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

/** Watching the whole board rather than any one seat. */
const EVERYONE = "everyone";
/** Watching through whoever holds the turn, seat by seat as it passes. */
const TURN_HOLDER = "turnHolder";

/**
 * Whose eyes a finished match is watched through.
 *
 * A fogged match is two games until it ends: each player spent it reading a
 * board the other could not see. Once it is over there is nothing left to
 * protect, so every seat can be looked through, and the losing side's view is
 * usually the one worth reading — it holds the moment the game turned, which
 * the winner never saw.
 *
 * The value is the engine's, not this control's. The board's own keys move the
 * viewpoint as well, so what is selected here is whatever the engine last
 * reported rather than whatever was last pressed.
 */
export function ViewpointSelector({
  armies,
  onChange,
  viewpoint,
}: {
  armies: MatchArmy[];
  onChange: (playerId: number | null, followsActivePlayer: boolean) => void;
  viewpoint: ReplayViewpointChanged | null;
}) {
  const options = [
    { value: EVERYONE, label: "Everyone" },
    { value: TURN_HOLDER, label: "Turn holder" },
    ...armies.map((army) => ({
      value: String(army.entry.playerId),
      label: army.name,
    })),
  ];

  // It stands on ink, in the rail and the phone's dock, where a field's own
  // label reads dark on dark; the words beside it are the ink's, and the
  // field keeps its label for a screen reader.
  return (
    <HStack align="center" gap="3" wrap="wrap">
      <span aria-hidden="true" className={css(styles.label)}>
        Watching as
      </span>
      <Select
        isLabelHidden
        label="Watching as"
        onChange={(value) => {
          if (value === TURN_HOLDER) return onChange(null, true);
          if (value === EVERYONE) return onChange(null, false);
          onChange(Number(value), false);
        }}
        options={options}
        size="sm"
        value={selectedValue(viewpoint)}
        width={200}
      />
    </HStack>
  );
}

function selectedValue(viewpoint: ReplayViewpointChanged | null): string {
  if (viewpoint === null) return EVERYONE;
  if (viewpoint.followsActivePlayer) return TURN_HOLDER;
  // The engine leaves the seat out, rather than null, while watching everyone.
  const playerId = viewpoint.playerId ?? null;
  return playerId === null ? EVERYONE : String(playerId);
}

const styles = {
  label: css.raw({ textStyle: "supporting", color: "text.secondary" }),
};
