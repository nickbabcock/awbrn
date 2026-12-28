import { useImperativeHandle, useRef, type ComponentPropsWithRef } from "react";
import { bareInput, Field, fieldBox, type FieldProps } from "#/ui/Field.tsx";
import { IconClose, IconSearch } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/** A field for one line of text. A search field has a key that clears it. */
export function TextInput({
  css: override,
  description,
  error,
  id,
  isLabelHidden,
  isRequired,
  label,
  onChange,
  onEnter,
  onKeyDown,
  ref,
  size = "md",
  value,
  ...props
}: FieldProps &
  Omit<ComponentPropsWithRef<"input">, "className" | "onChange" | "size" | "style" | "value"> & {
    onChange: (value: string) => void;
    onEnter?: () => void;
    size?: "sm" | "md";
    value: string;
  }) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!);
  const isSearch = props.type === "search";
  return (
    <Field {...{ css: override, description, error, id, isLabelHidden, isRequired, label }}>
      {(control) => (
        <div className={css(fieldBox, size === "sm" && styles.small)}>
          {isSearch ? <IconSearch className={css(styles.icon)} size={16} /> : null}
          <input
            {...props}
            {...control}
            className={css(bareInput)}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              onKeyDown?.(event);
              if (event.key === "Enter" && !event.nativeEvent.isComposing) onEnter?.();
            }}
            ref={input}
            value={value}
          />
          {isSearch && value !== "" ? (
            <button
              aria-label={`Clear ${label}`}
              className={css(styles.clear)}
              onClick={() => {
                onChange("");
                input.current?.focus();
              }}
              type="button"
            >
              <IconClose size={16} />
            </button>
          ) : null}
        </div>
      )}
    </Field>
  );
}

const styles = {
  small: css.raw({ minBlockSize: { base: "32px", _coarse: "44px" }, paddingBlock: "0" }),
  icon: css.raw({ color: "text.secondary" }),
  clear: css.raw({
    position: "relative",
    display: "grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "20px",
    blockSize: "20px",
    color: "text.secondary",
    // As tall as the field, for a finger.
    _after: { content: '""', position: "absolute", inset: "-10px" },
  }),
};
