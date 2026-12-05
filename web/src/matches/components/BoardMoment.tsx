import { useAnnounce } from "@astryxdesign/core/hooks";
import { Text } from "@astryxdesign/core/Text";
import { HStack } from "@astryxdesign/core/Stack";
import { radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useState } from "react";
import { useGameStore } from "#/engine/store.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { momentWords } from "#/matches/components/board_moment.ts";

/**
 * The board's one authored moment: a turn beginning, or a power going up,
 * named in a pill over the top of the board, with the army's color swept
 * along its edges as a turn begins. Over within 600 ms (the board rings a
 * power's units itself), and put away by any press. With less motion the
 * pill stands still for a moment and nothing sweeps.
 *
 * It never holds the board: the next press goes to the board as it would
 * without it.
 */
export function BoardMoment({ nameOf }: { nameOf?: (playerId: number) => string | null }) {
  const moment = useGameStore((state) => state.moment);
  const roster = useGameStore((state) => state.playerRoster);
  const announce = useAnnounce({ hasReplace: true });
  const [shown, setShown] = useState<number | null>(null);
  const count = moment?.count ?? null;

  // A new moment is shown from the start, over any still showing.
  useEffect(() => {
    if (count === null) return;
    setShown(count);
  }, [count]);

  const isShown = moment !== null && shown === moment.count;
  useEffect(() => {
    if (!isShown) return;
    const putAway = () => setShown(null);
    window.addEventListener("keydown", putAway, { capture: true });
    window.addEventListener("pointerdown", putAway, { capture: true });
    return () => {
      window.removeEventListener("keydown", putAway, { capture: true });
      window.removeEventListener("pointerdown", putAway, { capture: true });
    };
  }, [isShown]);

  const words = moment === null ? null : momentWords(moment, roster, nameOf);
  const said = words?.announcement ?? null;
  useEffect(() => {
    if (said !== null && count !== null) announce(said);
  }, [announce, count, said]);

  if (!isShown || words === null) return null;
  const accent = words.factionCode
    ? factionColorVar(words.factionCode, "accent")
    : awbrnVars.textOnInkStrong;
  return (
    <>
      {moment.kind === "turn" ? (
        <>
          <i aria-hidden="true" {...stylex.props(styles.sweep, styles.top, styles.army(accent))} />
          <i
            aria-hidden="true"
            {...stylex.props(styles.sweep, styles.bottom, styles.army(accent))}
          />
        </>
      ) : null}
      <HStack
        align="center"
        aria-hidden="true"
        as="span"
        gap={2}
        onAnimationEnd={() => setShown(null)}
        xstyle={styles.pill}
      >
        <i {...stylex.props(styles.chip, styles.army(accent))} />
        <Text color="inherit" type="inherit" xstyle={styles.words}>
          {words.text}
        </Text>
      </HStack>
    </>
  );
}

/** Along the edge from the left, then gone. */
const sweep = stylex.keyframes({
  "0%": { transform: "scaleX(0)", opacity: 1 },
  "60%": { transform: "scaleX(1)", opacity: 1 },
  "100%": { transform: "scaleX(1)", opacity: 0 },
});

/** In, held, out: 600 ms in all. */
const pillMotion = stylex.keyframes({
  "0%": { opacity: 0, transform: "translateY(-4px)" },
  "20%": { opacity: 1, transform: "translateY(0)" },
  "80%": { opacity: 1, transform: "translateY(0)" },
  "100%": { opacity: 0, transform: "translateY(0)" },
});

/** Shown, then not: with less motion nothing moves or fades. */
const pillStill = stylex.keyframes({
  "0%": { opacity: 1 },
  "100%": { opacity: 0 },
});

const styles = stylex.create({
  sweep: {
    position: "absolute",
    insetInline: 0,
    blockSize: "4px",
    pointerEvents: "none",
    transformOrigin: "left center",
    // Over the board's focus ring, which a press on the board just drew.
    zIndex: 3,
    animationName: sweep,
    animationDuration: "500ms",
    animationTimingFunction: "cubic-bezier(0.2, 0, 0, 1)",
    animationFillMode: "forwards",
    display: {
      default: "block",
      [pageLayout.reducedMotionMedia]: "none",
    },
  },
  top: {
    insetBlockStart: 0,
  },
  bottom: {
    insetBlockEnd: 0,
  },
  army: (color: string) => ({
    backgroundColor: color,
  }),
  pill: {
    position: "absolute",
    insetBlockStart: spacingVars["--spacing-3"],
    insetInlineStart: "50%",
    translate: "-50% 0",
    zIndex: 3,
    maxInlineSize: `calc(100% - 2 * ${spacingVars["--spacing-3"]})`,
    paddingBlock: spacingVars["--spacing-1"],
    paddingInlineStart: spacingVars["--spacing-2"],
    paddingInlineEnd: spacingVars["--spacing-3"],
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: awbrnVars.ink900,
    boxShadow: `0 0 0 1px ${awbrnVars.ink700}`,
    color: awbrnVars.textOnInkStrong,
    pointerEvents: "none",
    animationName: {
      default: pillMotion,
      [pageLayout.reducedMotionMedia]: pillStill,
    },
    animationDuration: {
      default: "600ms",
      [pageLayout.reducedMotionMedia]: "1200ms",
    },
    animationTimingFunction: {
      default: "ease-out",
      [pageLayout.reducedMotionMedia]: "step-end",
    },
    animationFillMode: "forwards",
  },
  chip: {
    flexShrink: 0,
    inlineSize: spacingVars["--spacing-2"],
    blockSize: spacingVars["--spacing-3"],
    borderRadius: radiusVars["--radius-inner"],
  },
  words: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: awbrnVars.text13_5,
    fontWeight: 600,
  },
});
