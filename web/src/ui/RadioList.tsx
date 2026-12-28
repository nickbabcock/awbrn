import { RadioGroup } from "@ark-ui/react/radio-group";
import type { Ref } from "react";
import { fieldLabel } from "#/ui/Field.tsx";
import { css } from "#styled/css";

/** Picks one of a few choices, all in view, each with room to explain itself. */
export function RadioList<T extends string>({
  label,
  onChange,
  options,
  ref,
  value,
}: {
  label: string;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string; description?: string }[];
  ref?: Ref<HTMLDivElement>;
  value: T | null;
}) {
  return (
    <RadioGroup.Root
      className={css({ display: "grid", gap: "2" })}
      onValueChange={(change) => onChange(change.value as T)}
      ref={ref}
      value={value}
    >
      <RadioGroup.Label className={css(fieldLabel)}>{label}</RadioGroup.Label>
      {options.map((option) => (
        <RadioGroup.Item className={css(styles.item)} key={option.value} value={option.value}>
          <RadioGroup.ItemControl className={css(styles.dot)} />
          <RadioGroup.ItemText className={css({ textStyle: "body" })}>
            {option.label}
            {option.description ? (
              <span className={css(styles.description)}>{option.description}</span>
            ) : null}
          </RadioGroup.ItemText>
          <RadioGroup.ItemHiddenInput />
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

const styles = {
  item: css.raw({
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "2",
    cursor: "pointer",
  }),
  dot: css.raw({
    flexShrink: "0",
    inlineSize: "24px",
    blockSize: "24px",
    borderColor: { base: "rule.strong", _checked: "mark" },
    borderStyle: "solid",
    borderWidth: { base: "1px", _checked: "7px" },
    borderRadius: "50%",
    backgroundColor: "sheet",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _partFocusVisible: "solid" },
    outlineWidth: "2px",
  }),
  description: css.raw({ textStyle: "supporting", display: "block", color: "text.secondary" }),
};
