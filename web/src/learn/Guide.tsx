import { useEffect, useState } from "react";
import { coRoster } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { CoArt } from "#/components/CoArt.tsx";
import { useAnnounce } from "#/ui/announce.ts";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";
import type { Goal, LessonFile, Line, Standing } from "./lesson.ts";

/** The one commander of the lessons who is not on the player's side. */
export const ENEMY = "olaf";
export const armyOf = (who: string) => (who === ENEMY ? "bm" : "os");
export const nameOf = (who: string) => coRoster.find(({ key }) => key === who)?.displayName ?? who;

/** The commander at a side's head, stepping toward the board with each new thing they say. */
export function Speaker({ step, who }: { step: number; who: string }) {
  return (
    <span key={who} className={css(styles.enter)}>
      <span key={step} className={css(styles.enter, step > 0 && styles.lean)}>
        <CoArt coKey={who} facing="right" />
      </span>
    </span>
  );
}

/** What is said, a face beside whoever does not stand at the side's head. */
export function Speech({ lines, main }: { lines: readonly Line[]; main?: string }) {
  return lines.map(({ text, who }, index) => (
    <p key={text} className={css(styles.line, who !== main && styles.lineFaced)}>
      {who === main ? (
        <VisuallyHidden>{nameOf(who)}: </VisuallyHidden>
      ) : lines[index - 1]?.who === who ? (
        <span />
      ) : (
        <CoFace coKey={who} factionCode={armyOf(who)} size="md" />
      )}
      <span>{text}</span>
    </p>
  ));
}

/** The words that stand on each side: the last said there, the enemy's only until somebody answers. */
export function standingWords({ log }: Standing) {
  const ours = (lines: readonly Line[]) => lines.filter(({ who }) => who !== ENEMY);
  return {
    near: ours(log.findLast((lines) => ours(lines).length > 0) ?? []),
    far: (log.at(-1) ?? []).filter(({ who }) => who === ENEMY),
  };
}

export function useAnnounceLines(lines: readonly Line[]) {
  const announce = useAnnounce();
  const said = lines.map(({ text, who }) => `${nameOf(who)}: ${text}`).join(" ");
  useEffect(() => {
    if (said) announce(said);
  }, [announce, said]);
}

/** Says each new thing, and each new goal, to a screen reader. */
export function useGuideAnnouncer({ goals }: LessonFile, { log, met }: Standing) {
  useAnnounceLines(log.at(-1) ?? []);
  const goal = goals[met]?.text;
  const announceGoal = useAnnounce();
  useEffect(() => {
    if (goal) announceGoal(`Goal: ${goal}.`);
  }, [announceGoal, goal]);
}

const FILL_MS = 320;
const REST_MS = 600;

/** The open goal. One just met fills with the army's color before the next takes its place; one too late does not. */
export function GoalLine({
  goals,
  standing: { happened, met },
}: {
  goals: readonly Goal[];
  standing: Standing;
}) {
  const [shown, setShown] = useState(met);
  const isFilled =
    met > shown && happened.some(({ id, type }) => type === "goal" && id === goals[shown]?.id);
  useEffect(() => {
    if (met === shown) return;
    const settle = () => setShown(met);
    const isStill = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!isFilled || isStill) return settle();
    const timer = window.setTimeout(settle, FILL_MS + REST_MS);
    window.addEventListener("pointerdown", settle, { once: true });
    window.addEventListener("keydown", settle, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", settle);
      window.removeEventListener("keydown", settle);
    };
  }, [isFilled, met, shown]);
  const goal = goals[Math.min(shown, goals.length - 1)];
  if (!goal) return null;
  return (
    <p className={css(styles.goal)}>
      <span className={css(styles.goalWord)}>Goal</span>
      <b className={css(styles.goalText)}>
        {goal.text}
        {isFilled ? (
          <span aria-hidden="true" className={css(styles.goalFill)}>
            {goal.text}
          </span>
        ) : null}
      </b>
    </p>
  );
}

const styles = {
  enter: css.raw({
    position: "absolute",
    inset: "0",
    animationName: { base: "stepIn", _reducedMotion: "none" },
    animationDuration: "240ms",
    animationTimingFunction: "[cubic-bezier(.2, .8, .2, 1)]",
  }),
  lean: css.raw({
    animationName: { base: "lean", _reducedMotion: "none" },
    animationDuration: "180ms",
  }),
  line: css.raw({
    margin: "0",
    flexShrink: "0",
    fontSize: {
      base: "16",
      _flankWide: "20",
      _flankShort: "15",
      _flankShorter: "14",
      _flankSide: "13",
    },
    fontWeight: "650",
    lineHeight: "1.35",
    textWrap: "pretty",
  }),
  lineFaced: css.raw({
    display: "grid",
    gridTemplateColumns: "64px minmax(0, 1fr)",
    alignItems: "center",
    columnGap: "3",
  }),
  goal: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    gap: "0.5",
    margin: "0",
    marginBlockStart: "1",
    paddingBlockStart: "2.5",
    borderBlockStartColor: "army.soft",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "2px",
  }),
  goalWord: css.raw({ fontSize: "13", fontWeight: "700" }),
  goalText: css.raw({
    position: "relative",
    color: "text",
    fontSize: { base: "17", _flankWide: "22", _flankShorter: "15", _flankSide: "14" },
    fontStretch: "105%",
    fontWeight: "850",
    lineHeight: "1.2",
  }),
  goalFill: css.raw({
    position: "absolute",
    inset: "[0 -6px]",
    paddingInline: "[6px]",
    backgroundColor: "army.accent",
    color: "army.on",
    animationName: { base: "fill", _reducedMotion: "none" },
    animationDuration: "320ms",
    animationTimingFunction: "[linear]",
  }),
};
