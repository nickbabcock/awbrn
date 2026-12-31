import { useEffect, useEffectEvent, useState } from "react";
import { MatchNotice } from "#/matches/components/MatchFrame.tsx";
import { GoKey } from "#/matches/components/MatchKeys.tsx";
import { LocalBoard, useAsk } from "#/matches/components/LocalBoard.tsx";
import { useReplayRunner } from "#/engine/runtime_context.tsx";
import { CoFace } from "#/components/CoFace.tsx";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";
import {
  armyOf,
  GoalLine,
  nameOf,
  Speaker,
  Speech,
  standingWords,
  useGuideAnnouncer,
} from "./Guide.tsx";
import { markOf, PLAYER, type LessonFile, type Standing } from "./lesson.ts";
import { TileMark } from "./TileMark.tsx";
import { useLesson } from "./useLesson.ts";

/** How long the board stands won before the map takes its place. */
const WON_MS = 2600;

/** A lesson: a match on a written position, with a commander talking beside it. */
export function LessonScreen({
  lesson,
  onWin,
}: {
  lesson: LessonFile;
  onWin: (standing: Standing) => void;
}) {
  const runner = useReplayRunner();
  const asks = useAsk();
  const play = useLesson(runner, lesson);
  const { doing, standing } = play;
  const words = standingWords(standing);
  const mark = markOf(lesson, standing, doing);
  useGuideAnnouncer(lesson, standing);

  const leave = useEffectEvent(() => onWin(standing));
  const isWon = standing.end === "won";
  useEffect(() => {
    if (!isWon) return;
    const timer = window.setTimeout(leave, WON_MS);
    return () => window.clearTimeout(timer);
  }, [isWon]);

  const { goals } = lesson;
  const hasHints = (goals[standing.met]?.hints.length ?? 0) > 0;
  const isTurn = standing.board?.turn.active_player === String(PLAYER);
  const isLost = standing.end === "lost";
  const outline = css.raw(quietKey.outline, styles.key);
  const keys = isWon ? null : (
    <HStack gap="1.5">
      {hasHints && !isLost ? (
        <Button
          isDisabled={!isTurn}
          label="Hint"
          onClick={play.giveHint}
          variant="secondary"
          css={outline}
        />
      ) : null}
      <Button
        isDisabled={!(isTurn || isLost) || !play.canTakeBack}
        label="Take back"
        onClick={play.takeBack}
        variant="secondary"
        css={outline}
      />
    </HStack>
  );
  const goKey = isLost ? <GoKey label="Try again" onPress={play.tryAgain} /> : null;

  return (
    <LocalBoard
      asks={asks}
      back={<BackKey label="All lessons" to="/learn" />}
      boardCount={play.boardCount}
      failure={play.failure ? <MatchNotice title={play.failure} /> : null}
      far={words.far.length > 0 ? <Speech lines={words.far} main="olaf" /> : null}
      goKey={goKey}
      isOver={standing.end !== null}
      keys={keys}
      lost="The lesson starts again."
      near={
        <>
          <div className={css(styles.words)}>
            <Speech lines={words.near} main={lesson.speaker} />
          </div>
          <GoalLine goals={goals} standing={standing} />
        </>
      }
      onOrder={play.order}
      overlay={mark && standing.end !== "won" ? <TileMark {...mark} /> : null}
      runner={runner}
      scoreline={<Band lesson={lesson} standing={standing} />}
      seat={PLAYER}
      stand={<Speaker step={standing.log.length} who={lesson.speaker} />}
      title={lesson.title}
    />
  );
}

/** A phone's commander: one line of what is said, the goal under it. A press goes on to the next. */
function Band({ lesson, standing }: { lesson: LessonFile; standing: Standing }) {
  const lines = standing.log.at(-1) ?? [];
  const [at, setAt] = useState({ lines, index: 0 });
  const index = at.lines === lines ? at.index : 0;
  const line = lines[index];
  const who = line?.who ?? lesson.speaker;
  return (
    <div data-army={armyOf(who)} className={css(styles.band)}>
      <button
        aria-label={
          line && lines.length > 1
            ? `${nameOf(who)}: ${line.text} ${index + 1} of ${lines.length}. Next line`
            : undefined
        }
        disabled={lines.length < 2}
        onClick={() => setAt({ lines, index: (index + 1) % lines.length })}
        type="button"
        className={css(styles.said)}
      >
        <CoFace coKey={who} factionCode={armyOf(who)} size="md" />
        <span className={css(styles.saidText)}>{line?.text}</span>
        {lines.length > 1 ? (
          <b aria-hidden="true" className={css(styles.count)}>
            {index + 1}/{lines.length}
          </b>
        ) : null}
      </button>
      <span data-army="os" className={css(styles.bandGoal)}>
        {lesson.goals[Math.min(standing.met, lesson.goals.length - 1)]?.text}
      </span>
    </div>
  );
}

const styles = {
  // Gives way before the goal under it does.
  words: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "2.5",
    minBlockSize: "0",
    overflowY: "auto",
  }),
  key: css.raw({
    flexGrow: "1",
    flexBasis: { base: "0", _sideways: "auto" },
    minInlineSize: "0",
    paddingInline: { base: "1.5", _sideways: "0.5" },
    fontSize: { base: "14", _sideways: "12" },
    fontStretch: { base: "100%", _sideways: "75%" },
  }),
  band: css.raw({
    display: "grid",
    gridTemplateRows: "minmax(0, 1fr) 26px",
    blockSize: "104px",
    backgroundColor: "army.wash",
    color: "army.text",
  }),
  said: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2.5",
    minInlineSize: "0",
    padding: "0",
    paddingInlineStart: "2",
    paddingInlineEnd: "2.5",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    textAlign: "start",
    outlineOffset: "-3px",
  }),
  saidText: css.raw({
    flexGrow: "1",
    minInlineSize: "0",
    fontSize: "13.5",
    fontStretch: "88%",
    fontWeight: "600",
    lineHeight: "1.3",
    lineClamp: "4",
  }),
  count: css.raw({ alignSelf: "flex-end", paddingBlockEnd: "1.5", fontSize: "12" }),
  bandGoal: css.raw({
    overflow: "hidden",
    paddingInline: "2",
    backgroundColor: "army.accent",
    color: "army.on",
    fontSize: "13",
    fontStretch: "88%",
    fontWeight: "800",
    lineHeight: "26px",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
};
