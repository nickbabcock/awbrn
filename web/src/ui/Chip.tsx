import type { ReactNode } from "react";
import { Button } from "#/ui/Button.tsx";
import { IconCheck } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/** A key that toggles one filter. Pressed, it shows a check, so the state never rides on color alone. */
export function Chip({
  isPressed,
  label,
  onPressedChange,
}: {
  isPressed: boolean;
  label: string;
  onPressedChange: (isPressed: boolean) => void;
}) {
  return (
    <Button
      aria-pressed={isPressed}
      css={css.raw(styles.chip, isPressed && styles.pressed)}
      icon={isPressed ? <IconCheck /> : undefined}
      label={label}
      onClick={() => onPressedChange(!isPressed)}
      size="sm"
    />
  );
}

/** A wrapping row of chips, named for assistive tech. */
export function ChipGroup({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div
      aria-label={label}
      role="group"
      className={css({ display: "flex", flexWrap: "wrap", gap: "2" })}
    >
      {children}
    </div>
  );
}

const styles = {
  chip: css.raw({
    blockSize: { base: "34px", _phone: "44px", _coarse: "44px" },
    paddingInline: { base: "3", _phone: "3.5" },
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: { base: "sheet", _hover: "sheet", _active: "sheet" },
    color: "text.secondary",
    fontSize: "13.5",
    fontWeight: "600",
  }),
  pressed: css.raw({
    borderColor: "mark",
    backgroundColor: { base: "mark", _hover: "mark", _active: "mark" },
    color: "mark.on",
  }),
};
