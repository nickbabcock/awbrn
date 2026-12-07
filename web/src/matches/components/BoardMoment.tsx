import { useAnnounce } from "@astryxdesign/core/hooks";
import { Text } from "@astryxdesign/core/Text";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import { useGameStore } from "#/engine/store.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { freshMoment, momentWords } from "#/matches/components/board_moment.ts";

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
  // A moment marked before this board was put up is not news: it belongs to
  // the board that was here, or was already seen.
  const [seenBefore] = useState(() => useGameStore.getState().momentCount);
  const [shown, setShown] = useState<number | null>(null);
  const fresh = freshMoment(moment, seenBefore);
  const words = moment === null ? null : momentWords(moment, roster, nameOf);
  const latest = useRef(words);
  latest.current = words;

  // A new moment is shown from the start, over any still showing, and said
  // once.
  useEffect(() => {
    if (fresh === null) return;
    setShown(fresh);
    const said = latest.current?.announcement ?? null;
    if (said !== null) announce(said);
  }, [announce, fresh]);

  const isShown = fresh !== null && shown === fresh;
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

  if (!isShown || moment === null || words === null) return null;
  const accent = words.factionCode
    ? factionColorVar(words.factionCode, "accent")
    : awbrnVars.textOnInkStrong;
  return (
    <>
      {moment.kind === "turn" ? (
        <>
          <Stack
            aria-hidden="true"
            as="span"
            xstyle={[styles.sweep, styles.top, styles.army(accent)]}
          />
          <Stack
            aria-hidden="true"
            as="span"
            xstyle={[styles.sweep, styles.bottom, styles.army(accent)]}
          />
        </>
      ) : null}
      <HStack
        align="center"
        aria-hidden="true"
        as="span"
        gap={2}
        onAnimationEnd={() => setShown(null)}
        xstyle={[styles.pill, styles.lasts(moment.stillMs)]}
      >
        <Stack as="span" xstyle={[styles.chip, styles.army(accent)]} />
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
  "0%": { opacity: 0 },
  "20%": { opacity: 1 },
  "80%": { opacity: 1 },
  "100%": { opacity: 0 },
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
    blockSize: spacingVars["--spacing-1"],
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
    boxShadow: `0 0 0 ${borderVars["--border-width"]} ${awbrnVars.ink700}`,
    color: awbrnVars.textOnInkStrong,
    pointerEvents: "none",
    animationName: {
      default: pillMotion,
      [pageLayout.reducedMotionMedia]: pillStill,
    },
    animationTimingFunction: {
      default: "ease-out",
      [pageLayout.reducedMotionMedia]: "step-end",
    },
    animationFillMode: "forwards",
  },
  // With less motion the pill is the whole moment, so it stands as long as
  // the board holds the moment, which is longer the slower an archive
  // plays. It is still and lets every press through, so the stand delays
  // nothing.
  lasts: (stillMs: number) => ({
    animationDuration: {
      default: "600ms",
      [pageLayout.reducedMotionMedia]: `${stillMs}ms`,
    },
  }),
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
