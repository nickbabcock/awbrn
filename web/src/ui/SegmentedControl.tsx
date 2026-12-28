import { SegmentGroup } from "@ark-ui/react/segment-group";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** Picks one of a few short choices, side by side. */
export function SegmentedControl<T extends string>({
  css: override,
  itemCss,
  label,
  onChange,
  options,
  value,
}: {
  css?: SystemStyleObject;
  itemCss?: SystemStyleObject;
  label: string;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string }[];
  value: T;
}) {
  return (
    <SegmentGroup.Root
      aria-label={label}
      className={css(styles.root, override)}
      onValueChange={(change) => onChange(change.value as T)}
      orientation="horizontal"
      value={value}
    >
      {options.map((option) => (
        <SegmentGroup.Item
          className={css(styles.item, itemCss)}
          key={option.value}
          value={option.value}
        >
          <SegmentGroup.ItemText>{option.label}</SegmentGroup.ItemText>
          <SegmentGroup.ItemHiddenInput />
        </SegmentGroup.Item>
      ))}
    </SegmentGroup.Root>
  );
}

const styles = {
  root: css.raw({
    display: "inline-flex",
    alignItems: "stretch",
    gap: "[3px]",
    minBlockSize: { base: "40px", _coarse: "44px" },
    padding: "[3px]",
    borderColor: "rule",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "paper.well",
  }),
  item: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    paddingInline: "3",
    backgroundColor: { _hover: "tint.hover", _checked: { base: "mark", _hover: "mark" } },
    color: { base: "text.secondary", _checked: "mark.on" },
    cursor: "pointer",
    fontSize: "14",
    fontWeight: "600",
    whiteSpace: "nowrap",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _partFocusVisible: "solid" },
    outlineWidth: "2px",
    transitionProperty: "background-color, color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
};
