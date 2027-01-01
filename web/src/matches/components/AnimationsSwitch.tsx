import { chooseAnimations, useBoardAnimates } from "#/engine/board_animations.ts";
import { IconMotion } from "#/ui/icons.tsx";
import { MenuSwitch } from "#/ui/Switch.tsx";

/** Whether the board's units, buildings and weather move, as a row of its menu. */
export function AnimationsSwitch() {
  return (
    <MenuSwitch
      icon={<IconMotion size={16} />}
      label="Idle animations"
      onChange={chooseAnimations}
      value={useBoardAnimates()}
    />
  );
}
