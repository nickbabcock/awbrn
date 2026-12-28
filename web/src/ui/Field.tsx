import { useId, type ReactNode } from "react";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** What every field takes beside its own control. */
export type FieldProps = {
  css?: SystemStyleObject;
  description?: string;
  /** What is wrong with the value. */
  error?: string;
  isLabelHidden?: boolean;
  isRequired?: boolean;
  label: string;
};

/** A control under its label and description, and over what is wrong with it. */
export function Field({
  children,
  css: override,
  description,
  error,
  id,
  isLabelHidden = false,
  isRequired = false,
  label,
}: FieldProps & {
  /** Spread the props on the control. */
  children: (control: ReturnType<typeof controlProps>) => ReactNode;
  id?: string;
}) {
  const ownId = useId();
  const controlId = id ?? ownId;
  return (
    <div className={css(styles.field, override)}>
      <div className={css(isLabelHidden && unseen)}>
        <label className={css(styles.label)} htmlFor={controlId}>
          {label}
          {isRequired ? <span className={css(styles.quiet)}> ∙ Required</span> : null}
        </label>
        {description ? (
          <span className={css(styles.quiet, styles.description)} id={`${controlId}-description`}>
            {description}
          </span>
        ) : null}
      </div>
      <div>
        {children(controlProps(controlId, { description, error, isRequired }))}
        <div aria-live="polite" id={`${controlId}-error`}>
          {error ? <p className={css(fieldError)}>{error}</p> : null}
        </div>
      </div>
    </div>
  );
}

function controlProps(
  id: string,
  { description, error, isRequired }: Pick<FieldProps, "description" | "error" | "isRequired">,
) {
  const describedBy = [description && `${id}-description`, error && `${id}-error`]
    .filter(Boolean)
    .join(" ");
  return {
    id,
    "aria-describedby": describedBy || undefined,
    "aria-invalid": error !== undefined || undefined,
    "aria-required": isRequired || undefined,
  };
}

/** The box a value is typed in. It wears the ring of the input inside it. */
export const fieldBox = css.raw({
  display: "flex",
  alignItems: "center",
  gap: "2",
  inlineSize: "100%",
  minBlockSize: "44px",
  paddingBlock: "1",
  paddingInline: "2",
  borderColor: "rule.strong",
  borderStyle: "solid",
  borderWidth: "2px",
  backgroundColor: "ink.950",
  color: "text",
  fontSize: "15",
  lineHeight: "1.5",
  outlineColor: "mark",
  outlineOffset: "2px",
  outlineWidth: "2px",
  outlineStyle: { base: "none", _inputFocus: "solid" },
  opacity: { _inputOff: "0.45" },
});

/** The input itself: the box around it has the look. */
export const bareInput = css.raw({
  flexGrow: "1",
  minInlineSize: "0",
  inlineSize: "100%",
  // iOS zooms the page to a field set smaller than 16px.
  fontSize: { _coarse: "[max(16px, 1em)]" },
  lineHeight: "1.5",
  outlineStyle: "none",
});

export const fieldLabel = css.raw({ textStyle: "label", color: "text" });

export const fieldError = css.raw({
  padding: "2",
  backgroundColor: "danger.wash",
  color: "danger",
  fontSize: "13",
  lineHeight: "1.4",
});

/** For words only a screen reader needs. */
export const unseen = css.raw({
  position: "absolute",
  inlineSize: "1px",
  blockSize: "1px",
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
});

const styles = {
  field: css.raw({ display: "grid", gap: "1", minInlineSize: "0", alignContent: "start" }),
  label: css.raw(fieldLabel, { display: "block" }),
  quiet: css.raw({ textStyle: "supporting", color: "text.secondary" }),
  description: css.raw({ display: "block" }),
};
