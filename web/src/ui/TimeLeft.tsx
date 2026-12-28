import { HStack } from "@astryxdesign/core/Stack";
import { textSizeVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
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
    <HStack
      align="center"
      aria-label={label && note ? `${label} ${note}` : label}
      as="span"
      gap={1.5}
      role={label ? "timer" : undefined}
      xstyle={styles.root}
    >
      <Figure size="lg" tone={tones[tone]} xstyle={sizes[size]}>
        {value}
      </Figure>
      {note ? <span {...stylex.props(styles.note)}>{note}</span> : null}
    </HStack>
  );
}

const tones: Record<"default" | "urgent" | "theirs", FigureTone> = {
  default: "primary",
  urgent: "warn",
  theirs: "secondary",
};

const styles = stylex.create({
  root: {
    display: "inline-flex",
    // On a narrow tile the note goes under the figure.
    flexWrap: "wrap",
    whiteSpace: "nowrap",
  },
  note: {
    fontSize: textSizeVars["--font-size-base"],
    fontWeight: 650,
  },
});

const sizes = stylex.create({
  row: { fontSize: textSizeVars["--font-size-lg"] },
  tile: { fontSize: "42px", wordSpacing: 0 },
  stage: {
    fontSize: { default: "88px", [pageLayout.phoneMedia]: "60px" },
    letterSpacing: "-0.01em",
    lineHeight: 0.9,
    wordSpacing: "0.06em",
  },
});
