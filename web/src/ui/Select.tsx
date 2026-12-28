import { createListCollection } from "@ark-ui/react/collection";
import { Select as Ark } from "@ark-ui/react/select";
import { useMemo, useState } from "react";
import { fieldLabel, unseen } from "#/ui/Field.tsx";
import { IconCheck, IconChevronDown } from "#/ui/icons.tsx";
import { InfoTip } from "#/ui/InfoTip.tsx";
import { floating } from "#/ui/Popover.tsx";
import { Layer } from "#/ui/Layer.tsx";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { css } from "#styled/css";

type Option<T extends string> = T | { value: T; label: string };

/** Picks one of a short list. */
export function Select<T extends string>({
  isLabelHidden = false,
  label,
  labelTip,
  onChange,
  options,
  size = "md",
  value,
  width,
}: {
  isLabelHidden?: boolean;
  label: string;
  labelTip?: string;
  onChange: (value: T) => void;
  options: readonly Option<T>[];
  size?: "sm" | "md";
  value: T;
  width?: number | string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  useBackCloses(isOpen, () => setIsOpen(false));
  const collection = useMemo(
    () =>
      createListCollection({
        items: options.map((option) =>
          typeof option === "string" ? { value: option, label: option as string } : option,
        ),
      }),
    [options],
  );

  return (
    <Ark.Root
      className={css(styles.root)}
      collection={collection}
      onOpenChange={({ open }) => setIsOpen(open)}
      onValueChange={({ items: [item] }) => item && onChange(item.value)}
      open={isOpen}
      positioning={{ sameWidth: true, gutter: 4 }}
      style={{ inlineSize: width }}
      value={[value]}
    >
      <span className={css({ display: "flex", alignItems: "center", gap: "1" })}>
        <Ark.Label className={css(fieldLabel, isLabelHidden && unseen)}>{label}</Ark.Label>
        {labelTip ? <InfoTip content={labelTip} label={`About ${label}`} /> : null}
      </span>
      <Ark.Context>
        {(select) => {
          const { onKeyDown, ...trigger } = select.getTriggerProps();
          return (
            <button
              {...trigger}
              className={css(styles.trigger, size === "sm" && styles.small)}
              // Left and Right stay with the page, where they step a replay.
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") onKeyDown?.(event);
              }}
            >
              <Ark.ValueText className={css(styles.value)} />
              <IconChevronDown size={16} />
            </button>
          );
        }}
      </Ark.Context>
      <Layer>
        <Ark.Positioner>
          <Ark.Content className={css(floating, styles.list)}>
            {collection.items.map((item) => (
              <Ark.Item className={css(styles.option)} item={item} key={item.value}>
                <Ark.ItemText>{item.label}</Ark.ItemText>
                <Ark.ItemIndicator>
                  <IconCheck size={16} />
                </Ark.ItemIndicator>
              </Ark.Item>
            ))}
          </Ark.Content>
        </Ark.Positioner>
      </Layer>
    </Ark.Root>
  );
}

const styles = {
  root: css.raw({ display: "grid", gap: "1", minInlineSize: "0" }),
  trigger: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "2",
    inlineSize: "100%",
    minBlockSize: "44px",
    paddingInline: "3",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: "ink.950",
    color: "text",
    fontSize: "15",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  small: css.raw({ minBlockSize: { base: "32px", _coarse: "44px" }, paddingInline: "2" }),
  value: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  list: css.raw({ maxBlockSize: "min(var(--available-height), 320px)", fontSize: "15" }),
  option: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "2",
    minBlockSize: { base: "36px", _coarse: "44px" },
    paddingInline: "3",
    backgroundColor: { _highlighted: "paper.well" },
    fontWeight: { _checked: "700" },
    cursor: "pointer",
  }),
};
