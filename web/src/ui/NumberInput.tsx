import { useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { bareInput, Field, fieldBox, type FieldProps } from "#/ui/Field.tsx";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/**
 * A field for a number. What is typed counts once the player leaves the field
 * or presses Enter, brought inside `min` and `max`; the arrow keys step it.
 */
export function NumberInput({
  boxCss,
  css: override,
  description,
  error,
  formatValue = String,
  icon,
  id,
  isDecimal = false,
  isLabelHidden,
  isRequired,
  label,
  max = Infinity,
  min = -Infinity,
  onChange,
  step = 1,
  units,
  value,
  ...props
}: FieldProps &
  Omit<
    ComponentPropsWithRef<"input">,
    "className" | "max" | "min" | "onChange" | "step" | "style" | "type" | "value"
  > & {
    boxCss?: SystemStyleObject;
    /** How the number reads while nobody is typing. */
    formatValue?: (value: number) => string;
    icon?: ReactNode;
    isDecimal?: boolean;
    max?: number;
    min?: number;
    onChange: (value: number) => void;
    step?: number;
    units?: string;
    value: number | null | undefined;
  }) {
  /** What is in the field while it has the focus. */
  const [draft, setDraft] = useState<string | null>(null);
  /** The draft was left as something the field cannot take, and stays to be mended. */
  const [isRefused, setIsRefused] = useState(false);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    // A value from elsewhere takes the place of a refused draft.
    if (isRefused) {
      setDraft(null);
      setIsRefused(false);
    }
  }

  const change = (next: number) => {
    const whole = isDecimal ? next : Math.round(next);
    const inside = Math.min(max, Math.max(min, whole));
    if (inside !== value) onChange(inside);
    return inside;
  };
  /** Takes the draft in, or refuses it and leaves the value as it was. An empty one brings the value back. */
  const commit = (then: (value: number | null | undefined) => string | null) => {
    const typed = parseNumber(draft);
    const isTaken = typed === undefined ? !draft?.trim() : isDecimal || Number.isInteger(typed);
    setIsRefused(!isTaken);
    if (isTaken) setDraft(then(typed === undefined ? value : change(typed)));
  };
  const refusal = isDecimal ? "Enter a number" : "Enter a whole number";

  return (
    <Field
      {...{ css: override, description, id, isLabelHidden, isRequired, label }}
      error={isRefused ? refusal : error}
    >
      {(control) => (
        <div className={css(fieldBox, boxCss)}>
          {icon}
          <input
            {...props}
            {...control}
            aria-valuemax={Number.isFinite(max) ? max : undefined}
            aria-valuemin={Number.isFinite(min) ? min : undefined}
            aria-valuenow={value ?? undefined}
            autoComplete="off"
            className={css(bareInput)}
            inputMode={isDecimal ? "decimal" : "numeric"}
            onBlur={() => commit(() => null)}
            onChange={(event) => {
              setDraft(event.target.value);
              setIsRefused(false);
            }}
            onFocus={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                commit((taken) => String(taken ?? ""));
              } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                setIsRefused(false);
                const from = parseNumber(draft) ?? value ?? Math.max(min, 0);
                const next = from + (event.key === "ArrowUp" ? step : -step);
                // Free of the noise a decimal step leaves.
                setDraft(String(change(Number(next.toFixed(6)))));
              }
            }}
            role="spinbutton"
            type="text"
            value={draft ?? (value == null ? "" : formatValue(value))}
          />
          {units ? (
            <span className={css({ color: "text.secondary", whiteSpace: "nowrap" })}>{units}</span>
          ) : null}
        </div>
      )}
    </Field>
  );
}

function parseNumber(text: string | null): number | undefined {
  const plain = text?.replaceAll(",", "").trim();
  const number = Number(plain);
  return plain && Number.isFinite(number) ? number : undefined;
}
