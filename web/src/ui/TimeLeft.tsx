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
  isOnInk = false,
  label,
  size = "row",
  tone = "default",
  value,
}: {
  isOnInk?: boolean;
  label?: string;
  size?: "row" | "lead" | "strip" | "tile" | "stage";
  tone?: "default" | "urgent" | "theirs";
  value: string;
}) {
  return (
    <HStack
      align="center"
      aria-label={label}
      as="span"
      gap={1.5}
      role={label ? "timer" : undefined}
      xstyle={styles.root}
    >
      <Figure size="lg" tone={(isOnInk ? inkTones : paperTones)[tone]} xstyle={sizes[size]}>
        {value}
      </Figure>
    </HStack>
  );
}

const paperTones: Record<"default" | "urgent" | "theirs", FigureTone> = {
  default: "primary",
  urgent: "warn",
  theirs: "secondary",
};

const inkTones: Record<"default" | "urgent" | "theirs", FigureTone> = {
  default: "on-ink-strong",
  urgent: "warn-on-ink",
  theirs: "on-ink-secondary",
};

const styles = stylex.create({
  root: {
    display: "inline-flex",
    whiteSpace: "nowrap",
  },
});

const sizes = stylex.create({
  row: { fontSize: textSizeVars["--font-size-lg"] },
  lead: { fontSize: textSizeVars["--font-size-3xl"] },
  tile: { fontSize: "42px", wordSpacing: 0 },
  stage: {
    fontSize: { default: "88px", [pageLayout.phoneMedia]: "60px" },
    letterSpacing: "-0.01em",
    lineHeight: 0.9,
    wordSpacing: "0.06em",
  },
  strip: { fontSize: textSizeVars["--font-size-xl"] },
});
