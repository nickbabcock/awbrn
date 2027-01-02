import { useEffect, useEffectEvent } from "react";
import { useReplayRunner } from "#/engine/runtime_context.tsx";
import { MatchNotice, useMatchMode } from "#/matches/components/MatchFrame.tsx";
import { GoKey } from "#/matches/components/MatchKeys.tsx";
import { LocalBoard, useAsk } from "#/matches/components/LocalBoard.tsx";
import { BackKey } from "#/ui/BackKey.tsx";
import { GoalLine, useGuideAnnouncer } from "./Guide.tsx";
import { Dialog } from "./Dialog.tsx";
import { lastTile, marksOf, PLAYER, type LessonFile, type Standing } from "./lesson.ts";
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
  const marks = play.isGiving ? [] : marksOf(lesson, standing, doing);
  useGuideAnnouncer(lesson, standing);

  const isWon = standing.end === "won";
  const win = useEffectEvent(() => onWin(standing));
  useEffect(() => {
    if (isWon) win();
  }, [isWon]);
  useBeat(isWon, WON_MS, onLeave);

  const { goals, setup } = lesson;
  const isTurn = standing.board?.turn.active_player === String(PLAYER);
  const isLost = standing.end === "lost";

  const isSide = useMatchMode() === "side";
  const goal = <GoalLine goals={goals} standing={standing} />;
  const dialog = (
    <Dialog
      // What was asked cannot be done in the enemy's turn.
      isPast={!isTurn && standing.end === null}
      inHand={doing.unit ? `${doing.unit.position.x},${doing.unit.position.y}` : undefined}
      standing={standing}
    />
  );

  return (
    <LocalBoard
      asks={asks}
      back={<BackKey label="All lessons" to="/learn" />}
      boardCount={play.boardCount}
      failure={play.failure ? <MatchNotice title={play.failure} /> : null}
      goKey={isLost ? <GoKey label="Try again" onPress={play.tryAgain} /> : null}
      isOver={standing.end !== null}
      hasNext={false}
      lost="The lesson starts again."
      // A phone on its side has no room for it under the power key.
      near={isSide ? <></> : goal}
      far={isSide ? <div data-army="os">{goal}</div> : undefined}
      onOrder={play.order}
      overlay={
        isWon ? (
          <BoardWave from={lastTile(standing)} size={[setup.map.width, setup.map.height]} />
        ) : (
          marks.map((mark) => <TileMark key={mark.tile.join()} {...mark} />)
        )
      }
      runner={runner}
      foot={dialog}
      scoreline={
        <div data-army="os">
          {dialog}
          <GoalLine goals={goals} isRow standing={standing} />
        </div>
      }
      seat={PLAYER}
      title={lesson.title}
    />
  );
}
