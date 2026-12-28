import { css } from "#styled/css";
import { Figure, type FigureTone } from "#/ui/Figure.tsx";

/**
 * A time figure. A low clock is a warning, never red.
 * Pass `label` ("3 minutes 42 seconds left") so the figure reads as a time.
 */
export function TimeLeft({
  label,
  note,
  size = "row",
  tone = "default",
  value,
}: {
  label?: string;
  /** What the time is for, in small letters after it. */
  note?: string;
  size?: "row" | "tile" | "stage";
  tone?: "default" | "urgent" | "theirs";
  value: string;
}) {
  return (
    <span
      aria-label={label && note ? `${label} ${note}` : label}
      role={label ? "timer" : undefined}
      // On a narrow tile the note goes under the figure.
      className={css({
        display: "inline-flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "1.5",
        whiteSpace: "nowrap",
      })}
    >
      <Figure size="lg" tone={tones[tone]} css={sizes[size]}>
        {value}
      </Figure>
      {note ? <span className={css({ fontSize: "15", fontWeight: "650" })}>{note}</span> : null}
    </span>
  );
}

const tones: Record<"default" | "urgent" | "theirs", FigureTone> = {
  default: "primary",
  urgent: "warn",
  theirs: "secondary",
};

const sizes = {
  row: css.raw({ fontSize: "18" }),
  tile: css.raw({ fontSize: "[42px]", wordSpacing: "0" }),
  stage: css.raw({
    fontSize: { base: "[88px]", _phone: "[60px]" },
    letterSpacing: "-0.01em",
    lineHeight: "0.9",
    wordSpacing: "0.06em",
  }),
};
