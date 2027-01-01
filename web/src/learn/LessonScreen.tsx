import { useEffect, useEffectEvent } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { useReplayRunner } from "#/engine/runtime_context.tsx";
import { MatchNotice } from "#/matches/components/MatchFrame.tsx";
import { GoKey } from "#/matches/components/MatchKeys.tsx";
import { LocalBoard, useAsk } from "#/matches/components/LocalBoard.tsx";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";
import {
  armyOf,
  ENEMY,
  GoalLine,
  Speaker,
  Speech,
  spokenBy,
  standingWords,
  useGuideAnnouncer,
} from "./Guide.tsx";
import { lastTile, markOf, PLAYER, type LessonFile, type Standing } from "./lesson.ts";
import { BoardWave, TileMark } from "./TileMark.tsx";
import { useBeat } from "./useBeat.ts";
import { useLesson } from "./useLesson.ts";

/** How long the board stands won before the map takes its place. */
const WON_MS = 2600;

/** A lesson: a match on a written position, with a commander talking beside it. */
export function LessonScreen({
  lesson,
  onLeave,
  onWin,
}: {
  lesson: LessonFile;
  /** The won board has been seen. */
  onLeave: () => void;
  onWin: (standing: Standing) => void;
}) {
  const runner = useReplayRunner();
  const asks = useAsk();
  const play = useLesson(runner, lesson);
  const { doing, standing } = play;
  const words = standingWords(standing);
  const mark = play.isGiving ? null : markOf(lesson, standing, doing);
  useGuideAnnouncer(lesson, standing);

  const isWon = standing.end === "won";
  const win = useEffectEvent(() => onWin(standing));
  useEffect(() => {
    if (isWon) win();
  }, [isWon]);
  useBeat(isWon, WON_MS, onLeave);

  const { goals, setup, speaker } = lesson;
  const isTurn = standing.board?.turn.active_player === String(PLAYER);
  const isLost = standing.end === "lost";
  const canTakeBack = (isTurn || isLost) && play.entries.length > 0;
  const outline = css.raw(quietKey.outline, styles.key);
  const hasHints = !isLost && (goals[standing.met]?.hints.length ?? 0) > 0;
  const keys = isWon ? null : (
    <HStack gap="1.5">
      {hasHints ? (
        <Button
          isDisabled={!isTurn}
          label="Hint"
          onClick={play.giveHint}
          variant="secondary"
          css={outline}
        />
      ) : null}
      <Button
        isDisabled={!canTakeBack}
        label="Take back"
        onClick={play.takeBack}
        variant="secondary"
        css={outline}
      />
    </HStack>
  );

  return (
    <LocalBoard
      asks={asks}
      back={<BackKey label="All lessons" to="/learn" />}
      boardCount={play.boardCount}
      dockKeys={keys}
      failure={play.failure ? <MatchNotice title={play.failure} /> : null}
      goKey={isLost ? <GoKey label="Try again" onPress={play.tryAgain} /> : null}
      isOver={standing.end !== null}
      hasNext={false}
      keys={keys}
      lost="The lesson starts again."
      near={<GoalLine goals={goals} standing={standing} />}
      onOrder={play.order}
      overlay={
        isWon ? (
          <BoardWave from={lastTile(standing)} size={[setup.map.width, setup.map.height]} />
        ) : mark ? (
          <TileMark {...mark} />
        ) : null
      }
      runner={runner}
      scoreline={<Band lesson={lesson} standing={standing} />}
      seat={PLAYER}
      stands={{
        near: <Speaker spoken={spokenBy(speaker, standing)} who={speaker} />,
        far: <Speaker spoken={spokenBy(ENEMY, standing)} who={ENEMY} />,
        isGuest: speaker !== setup.armies[PLAYER]?.co,
      }}
      title={lesson.title}
      words={{
        near: <Speech lines={words.near} main={speaker} />,
        far: <Speech lines={words.far} main={ENEMY} />,
      }}
    />
  );
}

/** A phone's commander, with all that is said, over the goal. */
function Band({ lesson, standing }: { lesson: LessonFile; standing: Standing }) {
  const { log } = standing;
  // Yesterday's last words stand until there are others.
  const { far, near } = standingWords({
    ...standing,
    log: log.slice(0, log.findLastIndex((lines) => lines.length > 0) + 1),
  });
  const lines = [...near, ...far];
  const who = lines[0]?.who ?? lesson.speaker;
  return (
    <div data-army="os" className={css({ backgroundColor: "ink.900" })}>
      <div data-army={armyOf(who)} className={css(styles.band)}>
        <span aria-hidden="true" className={css(styles.bust)}>
          <CoArt coKey={who} facing="right" x="50%" y={8} />
        </span>
        {/* Another thing said starts at its top. */}
        <div key={standing.log.length} className={css(styles.said)}>
          <Speech lines={lines} main={who} />
        </div>
      </div>
      <GoalLine goals={lesson.goals} isRow standing={standing} />
    </div>
  );
}

const styles = {
  key: css.raw({
    flexGrow: "1",
    flexBasis: { base: "0", _sideways: "auto" },
    minInlineSize: "0",
    paddingInline: { base: "1.5", _sideways: "0.5" },
    fontSize: { base: "14", _sideways: "12" },
    fontStretch: { base: "100%", _sideways: "75%" },
  }),
  // One height whatever is said, so the board under it never moves.
  band: css.raw({
    display: "grid",
    gridTemplateColumns: "104px minmax(0, 1fr)",
    blockSize: "min(184px, 24dvh)",
    backgroundColor: "army.accent",
    color: "army.on",
  }),
  bust: css.raw({ position: "relative", overflow: "hidden", backgroundColor: "army.dark" }),
  said: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "1.5",
    minBlockSize: "0",
    paddingBlock: "2",
    paddingInline: "2.5",
    fontSize: "14",
    fontStretch: "92%",
    overflowY: "auto",
  }),
};
