import { useEffect, useState, type CSSProperties } from "react";
import { coRoster } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { CoArt } from "#/components/CoArt.tsx";
import { useAnnounce } from "#/ui/announce.ts";
import { css } from "#styled/css";
import { progressOf, type Goal, type LessonFile, type Line, type Standing } from "./lesson.ts";
import { useBeat } from "./useBeat.ts";

/** The one commander of the lessons who is not on the player's side. */
export const ENEMY = "olaf";
export const armyOf = (who: string) => (who === ENEMY ? "bm" : "os");
export const nameOf = (who: string) => coRoster.find(({ key }) => key === who)?.displayName ?? who;

/** The commander at a side's head, leaning toward the board with each thing they say. */
export function Speaker({
  isOut,
  spoken,
  who,
}: {
  isOut?: boolean;
  /** How many times they have spoken. */
  spoken: number;
  who: string;
}) {
  const isEnemy = who === ENEMY;
  // Each steps in from the outer edge and leans to the board.
  const toBoard = { "--to-board": isEnemy ? -1 : 1 } as CSSProperties;
  return (
    <span key={who} className={css(styles.step, styles.enter)} style={toBoard}>
      <span key={spoken} className={css(styles.step, spoken > 0 && styles.lean)}>
        <CoArt coKey={who} facing={isEnemy ? "left" : "right"} isOut={isOut} />
      </span>
    </span>
  );
}

/** What is said, under the name of who says it, with a face for whoever is not in the picture. */
export function Speech({ lines, main }: { lines: readonly Line[]; main?: string }) {
  return lines.map(({ text, who }, index) => (
    <p key={text} className={css(styles.line)}>
      {lines[index - 1]?.who === who ? null : (
        <b className={css(styles.name)}>
          {who === main ? null : <CoFace coKey={who} factionCode={armyOf(who)} isDecorative />}
          {nameOf(who)}
        </b>
      )}
      <span>{text}</span>
    </p>
  ));
}

const isEnemys = ({ who }: Line) => who === ENEMY;

/** The words on each side: the last said there today, the enemy's only until somebody answers. */
export function standingWords({ log }: Standing) {
  const today = log.slice(log.findLastIndex((lines) => lines.length === 0) + 1);
  const ours = today.findLast((lines) => !lines.every(isEnemys)) ?? [];
  return {
    near: ours.filter((line) => !isEnemys(line)),
    far: (log.at(-1) ?? []).filter(isEnemys),
  };
}

/**
 * What stands to be read, in the order it was said. Where the enemy alone spoke last, what our
 * side said before stays: it may still be to do. So does its last word on a morning with no news.
 */
export function standingVoices(standing: Standing): readonly Line[] {
  const last = standing.log.at(-1) ?? [];
  if (last.length === 0) {
    const ours = standing.log.findLast((lines) => !lines.every(isEnemys));
    return ours?.filter((line) => !isEnemys(line)) ?? [];
  }
  const { far, near } = standingWords(standing);
  return far.length < last.length ? last : [...near, ...far];
}

function useAnnounceLines(lines: readonly Line[]) {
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

const FILLED_MS = 920;

/** The open goal. One just met fills with the army's color before the next takes its place; one too late does not. */
export function GoalLine({
  goals,
  isRow = false,
  standing,
}: {
  goals: readonly Goal[];
  /** On one line, for a phone. */
  isRow?: boolean;
  standing: Standing;
}) {
  const { end, happened, met } = standing;
  const [shown, setShown] = useState(met);
  const isWon = end === "won";
  const isMet =
    met > shown && happened.some(({ id, type }) => type === "goal" && id === goals[shown]?.id);
  // One too late, or started again, gives its place at once.
  if (met !== shown && !isMet && !isWon) setShown(met);
  useBeat(isMet && !isWon, FILLED_MS, () => setShown(met));
  const goal = goals[isWon ? goals.length - 1 : shown];
  if (!goal) return null;
  const isFilled = isMet || isWon;
  // The last goal was not met, and its place is kept so the board stays where it is.
  const isRout = standing.said["win-rout"] !== undefined;
  // A match won another way leaves what was counted short.
  const tally = isWon ? null : progressOf(goal, standing);
  return (
    <p className={css(styles.goal, isRow && styles.goalRow, isRout && styles.goalHidden)}>
      <span className={css(styles.goalWord)}>Goal{tally ? ` ${tally.done}/${tally.of}` : ""}</span>
      <b className={css(styles.goalText, isRow && styles.goalTextRow)}>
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
  step: css.raw({ position: "absolute", inset: "0" }),
  enter: css.raw({
    animationName: { base: "stepIn", _reducedMotion: "none" },
    animationDuration: "240ms",
    animationTimingFunction: "[cubic-bezier(.2, .8, .2, 1)]",
  }),
  lean: css.raw({
    animationName: { base: "lean", _reducedMotion: "none" },
    animationDuration: "180ms",
  }),
  // Its size is the box's it stands in.
  line: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    gap: "0.5",
    margin: "0",
    fontWeight: "650",
    lineHeight: "1.3",
    textWrap: "pretty",
  }),
  name: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    fontSize: "[max(12px, 0.78em)]",
    fontWeight: "850",
    lineHeight: "1.2",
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
  goalRow: css.raw({
    flexDirection: "row",
    alignItems: "baseline",
    gap: "2",
    marginBlockStart: "0",
    paddingBlock: "1.5",
    paddingInline: "2.5",
    borderBlockStartStyle: "none",
    backgroundColor: "ink.900",
    color: "text.body",
  }),
  goalHidden: css.raw({ visibility: "hidden" }),
  goalWord: css.raw({ flexShrink: "0", fontSize: "13", fontWeight: "700" }),
  goalText: css.raw({
    position: "relative",
    color: "text",
    fontSize: { base: "17", _flankWide: "22", _flankShorter: "15", _flankSide: "14" },
    fontStretch: "105%",
    fontWeight: "850",
    lineHeight: "1.2",
  }),
  goalTextRow: css.raw({ fontSize: "14", fontStretch: "92%" }),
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
