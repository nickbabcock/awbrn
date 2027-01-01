import { Switch as Ark } from "@ark-ui/react/switch";
import type { ReactNode } from "react";
import { fieldLabel } from "#/ui/Field.tsx";
import { menuRow, menuRowIcon } from "#/ui/menuRow.ts";
import { css } from "#styled/css";

/** Turns one thing on or off at once. */
export function Switch({
  isBusy = false,
  isLabelHidden = false,
  label,
  onChange,
  value,
}: {
  isBusy?: boolean;
  isLabelHidden?: boolean;
  label: string;
  onChange: (value: boolean) => void;
  value: boolean;
}) {
  return (
    <Ark.Root
      checked={value}
      className={css(styles.root)}
      onCheckedChange={({ checked }) => !isBusy && onChange(checked)}
    >
      <Ark.Control className={css(styles.track, isBusy && { cursor: "progress" })}>
        <Ark.Thumb className={css(styles.thumb)} />
      </Ark.Control>
      {isLabelHidden ? null : <Ark.Label className={css(fieldLabel)}>{label}</Ark.Label>}
      <Ark.HiddenInput
        aria-busy={isBusy || undefined}
        aria-label={isLabelHidden ? label : undefined}
        role="switch"
      />
    </Ark.Root>
  );
}

/** A row of a menu that turns one thing on or off, and leaves the menu open. */
export function MenuSwitch({
  icon,
  label,
  onChange,
  value,
}: {
  icon: ReactNode;
  label: string;
  onChange: (value: boolean) => void;
  value: boolean;
}) {
  return (
    <Ark.Root
      checked={value}
      className={css(menuRow, { position: "relative" })}
      onCheckedChange={({ checked }) => onChange(checked)}
    >
      <span aria-hidden="true" className={css(menuRowIcon)}>
        {icon}
      </span>
      <Ark.Label>{label}</Ark.Label>
      <Ark.Control className={css(styles.track)}>
        <Ark.Thumb className={css(styles.thumb)} />
      </Ark.Control>
      <Ark.HiddenInput role="switch" />
    </Ark.Root>
  );
}

const stepped = css.raw({
  transitionDuration: { base: "90ms", _reducedMotion: "0s" },
  transitionTimingFunction: "step",
});

const styles = {
  root: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    cursor: "pointer",
  }),
  track: css.raw(stepped, {
    display: "flex",
    alignItems: "center",
    flexShrink: "0",
    inlineSize: "40px",
    blockSize: "24px",
    borderRadius: "12px",
    padding: "1",
    backgroundColor: { base: "ink.600", _checked: "mark" },
    transitionProperty: "background-color",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _partFocusVisible: "solid" },
    outlineWidth: "2px",
  }),
  thumb: css.raw(stepped, {
    inlineSize: { base: "16px", _checked: "20px" },
    blockSize: { base: "16px", _checked: "20px" },
    borderRadius: "50%",
    backgroundColor: "sheet",
    transform: { _checked: "translateX(14px)" },
    transitionProperty: "transform",
  }),
};
