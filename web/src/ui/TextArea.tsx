import type { ComponentPropsWithRef } from "react";
import { bareInput, Field, fieldBox, type FieldProps } from "#/ui/Field.tsx";
import { css } from "#styled/css";

/** A field for a few lines of text. */
export function TextArea({
  css: override,
  description,
  error,
  id,
  isLabelHidden,
  isRequired,
  label,
  onChange,
  ...props
}: FieldProps &
  Omit<ComponentPropsWithRef<"textarea">, "className" | "onChange" | "style"> & {
    onChange: (value: string) => void;
  }) {
  return (
    <Field {...{ css: override, description, error, id, isLabelHidden, isRequired, label }}>
      {(control) => (
        <div className={css(fieldBox, { padding: "0" })}>
          <textarea
            {...props}
            {...control}
            className={css(bareInput, { paddingBlock: "1", paddingInline: "2" })}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      )}
    </Field>
  );
}
