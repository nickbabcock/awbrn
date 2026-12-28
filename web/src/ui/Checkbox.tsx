import { Checkbox as Ark } from "@ark-ui/react/checkbox";
import { fieldLabel } from "#/ui/Field.tsx";
import { IconCheck } from "#/ui/icons.tsx";
import { css } from "#styled/css";

export function Checkbox({
  label,
  onChange,
  value,
}: {
  label: string;
  onChange: (value: boolean) => void;
  value: boolean;
}) {
  return (
    <Ark.Root
      checked={value}
      className={css(styles.root)}
      onCheckedChange={({ checked }) => onChange(checked === true)}
    >
      <Ark.Control className={css(styles.box)}>
        <Ark.Indicator>
          <IconCheck size={16} />
        </Ark.Indicator>
      </Ark.Control>
      <Ark.Label className={css(fieldLabel)}>{label}</Ark.Label>
      <Ark.HiddenInput />
    </Ark.Root>
  );
}

const styles = {
  root: css.raw({
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "2",
    inlineSize: "fit-content",
    cursor: "pointer",
  }),
  box: css.raw({
    display: "grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "24px",
    blockSize: "24px",
    borderColor: { base: "rule.strong", _checked: "mark" },
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: { base: "sheet", _checked: "mark" },
    color: "mark.on",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _partFocusVisible: "solid" },
    outlineWidth: "2px",
  }),
};
