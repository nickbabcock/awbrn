import { Icon } from "@astryxdesign/core/Icon";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLeaving } from "#/matches/components/useLeaving.ts";
import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import {
  PhoneReplayBar,
  ReviewBarKey,
  ReviewFoot,
  type ReviewModel,
} from "#/components/StepControls.tsx";
import { useLatestSeek } from "#/components/use_latest_seek.ts";
import { EngineFailedNotice, ReplayFailedNotice } from "#/components/FailureNotices.tsx";
import { jumpMove, REPLAY_MOVES, runMove, stepMove, type ReplayMove } from "./replay_moves.ts";
import { pressPlayKey } from "./play_key.ts";
import { useReplayKeys } from "./replay_keys.ts";
import { TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useEngineFailure } from "#/engine/runtime_context.tsx";
import { useGameStore } from "#/engine/store.ts";
import type { ReplayPositionChanged } from "#/wasm/awbrn_wasm.js";
import { ArmySheet, type ArmyView } from "#/matches/components/Armies.tsx";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { ArmySide, DayHead, OtherArmies } from "#/matches/components/Flank.tsx";
import { lastStanding, pickFlanks } from "#/matches/components/flanks.ts";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { PhoneBoardKeys } from "#/matches/components/PhoneBoardKeys.tsx";
import { PhoneDock } from "#/matches/components/PhoneDock.tsx";
import { Scoreline } from "#/matches/components/Scoreline.tsx";
import { teamFromId } from "#/matches/teams.ts";
import {
  BATTLE_CALCULATOR_SHEET_MEDIA,
  BattleCalculator,
} from "#/matches/components/BattleCalculator.tsx";
import {
  useOpeningView,
  useTableLayout,
  WholeMapKey,
} from "#/matches/components/BoardControls.tsx";
import { BoardTable } from "#/matches/components/BoardTable.tsx";
import { LogMoment, TurnLog, TurnLogSheet } from "#/matches/components/TurnLog.tsx";
import { dayStarts, type LogBoundary } from "#/matches/components/turn_log.ts";
import {
  FLANKS_MIN,
  FOOT_HEIGHT,
  FullscreenKey,
  InkIconKey,
  MatchFrame,
  overBoard,
  useFullscreenEnabled,
  useMatchMode,
  WaitCell,
} from "#/matches/components/MatchFrame.tsx";
import { MatchMoment } from "#/matches/components/MatchMoment.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import {
  IconCalculator,
  IconDownload,
  IconFullScreen,
  IconKeyboard,
  IconLog,
  IconMore,
} from "#/ui/icons.tsx";
import { MenuRow, ModalSheet } from "#/ui/ModalSheet.tsx";
import { KeysHelp, openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import { useReplayAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";

/**
 * A replay, read back: a finished match at its own address, or an archive
 * loaded from a file.
 */
export function ReplayScreen({
  archiveKey,
  downloadHref,
  back,
  error,
  heading,
  lostOnReload,
  map,
  onRetry,
  outline,
  runner,
  title,
  viewpoint,
  views,
  winners,
}: {
  /** Loads another archive from a file. */
  archiveKey?: ReactNode;
  /** Where a finished match's archive is, for its menu. */
  downloadHref?: string;
  /** The way out, at the head of the near side. */
  back: ReactNode;
  /**
   * Why the archive could not be read, or its board loaded, as the page that
   * asked for it was told.
   */
  error: string | null;
  /** What heads the page, where it is not the map's name. */
  heading?: string;
  /** What a reload of the page loses, said when the engine fails. */
  lostOnReload?: string;
  map: { width: number; height: number } | null;
  /** Reads the archive again after it could not be read. */
  onRetry?: () => void;
  /** The archive's outline, one boundary per moment, read from the file as it loads. */
  outline: readonly LogBoundary[] | null;
  runner: GameRunner;
  title: string;
  viewpoint?: ReactNode;
  views: ArmyView[];
  /** The seats that won, where the match's record says; else the board's end does. */
  winners?: readonly number[];
}) {
  const replayPosition = useGameStore((state) => state.replayPosition);
  const nameOf = (playerId: number | null) =>
    views.find((view) => view.army.entry.playerId === playerId)?.army.name ?? null;
  useReplayAnnouncer(outline, nameOf);
  const {
    canvasContainerRef,
    enterFullscreen,
    exitFullscreen,
    focus,
    fullscreenMode,
    isFullscreen,
    surfaceRef,
  } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: stylex.props(styles.gameCanvas).className ?? "",
  });
  const isImmersiveNotice = useImmersiveNotice(fullscreenMode);
  // The board takes the keys once an archive opens, so the arrows step it
  // without a click on the board first.
  const isOpen = replayPosition !== null;
  useEffect(() => {
    if (isOpen) focus();
  }, [focus, isOpen]);
  useReplayKeys(() => runner.host.canvas, focus);
  const tableRef = useRef<HTMLDivElement>(null);
  const mode = useMatchMode();
  const isPhone = mode === "phone" || mode === "side";
  const isCalculatorCompact = useMediaQuery(BATTLE_CALCULATOR_SHEET_MEDIA);
  const isFullscreenEnabled = useFullscreenEnabled();
  const layout = useTableLayout(isPhone ? tableRef : surfaceRef, map, {
    beneath: isPhone ? 0 : FOOT_HEIGHT,
    beside: isPhone ? 0 : FLANKS_MIN,
    fills: isPhone,
  });
  // Each archive opens afresh, though the next may share the last one's map.
  const [archiveCount, setArchiveCount] = useState(0);
  useEffect(() => {
    if (replayPosition !== null) return;
    setArchiveCount((count) => count + 1);
  }, [replayPosition]);
  useOpeningView(runner, layout, archiveCount);
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false);
  const [isTileSheetOpen, setIsTileSheetOpen] = useState(false);
  const [isLogOpen, setIsLogOpen] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  // The army stays in the sheet while it closes, so its exit can play.
  const [sheetArmyId, setSheetArmyId] = useState<number | null>(null);
  const [isArmySheetOpen, setIsArmySheetOpen] = useState(false);
  const openArmySheet = (playerId: number) => {
    setSheetArmyId(playerId);
    setIsArmySheetOpen(true);
  };
  const [stepError, setStepError] = useState<string | null>(null);

  const lastStepRef = useRef<ReplayMove | null>(null);
  const failed = (stepFailure: unknown) => {
    setStepError(
      stepFailure instanceof Error ? stepFailure.message : "The replay could not be stepped.",
    );
    console.error("Error stepping the replay:", stepFailure);
  };
  // Dragged moments the engine has not yet drawn a frame for. Counted outside
  // React, so a drag does not redraw the screen for each one it sends.
  const scrubsShowingRef = useRef(0);
  // A drag let go before the engine drew its last moment, which the thumb
  // waits for.
  const isLandingRef = useRef(false);
  const [isLanding, setIsLanding] = useState(false);
  // Every move through the archive takes its turn in one queue, so a key and
  // a drag never race: one move is out, and only the newest waits behind it,
  // or, for steps, the sum of the steps pressed while it was out.
  // A dragged moment is not waited on. The engine draws the newest one it has
  // each frame, so the next can go at once. A key that follows waits for that
  // moment to be drawn, so it steps from where the drag landed.
  const [moves, isMoving] = useLatestSeek<ReplayMove>((step) => {
    lastStepRef.current = step;
    // Only when there is one to clear: an update here redraws the whole
    // screen, and a drag sends a move for every moment the thumb crosses.
    if (stepError !== null) setStepError(null);
    if (typeof step === "number") {
      scrubsShowingRef.current += 1;
      void runner
        .replayJump(step)
        .catch(failed)
        .finally(() => {
          scrubsShowingRef.current -= 1;
          if (scrubsShowingRef.current === 0 && isLandingRef.current) {
            isLandingRef.current = false;
            setIsLanding(false);
          }
        });
      return false;
    }
    void runMove(runner, step, (rest) => {
      // What is left of the move, for "Try again" to take from where it failed.
      lastStepRef.current = rest;
    }).then(
      () => moves.settle(),
      (stepFailure: unknown) => {
        failed(stepFailure);
        moves.fail();
      },
    );
    return true;
  }, REPLAY_MOVES);
  const stepReplay = (step: ReplayMove) => moves.request(step);

  // The outline is read from the file in the page; one that does not count
  // the engine's actions describes some other reading of the archive.
  const boundaries =
    outline !== null && (replayPosition === null || outline.length === replayPosition.total + 1)
      ? outline
      : null;
  // Until the engine reports where the archive opens, the bar stands at the
  // opening with its keys held, so the screen does not reflow when it does.
  const position: Pick<
    ReplayPositionChanged,
    "index" | "total" | "day" | "previousTurnIndex" | "nextTurnIndex"
  > | null =
    replayPosition ??
    (boundaries === null
      ? null
      : {
          index: 0,
          total: boundaries.length - 1,
          day: boundaries[0]?.day ?? 1,
        });
  const review: ReviewModel | null =
    position === null
      ? null
      : {
          position: { index: position.index, total: position.total },
          isAtLatest: position.index >= position.total,
          canStepBack: position.index > 0,
          canStepForward: position.index < position.total,
          canStepTurnBack: position.previousTurnIndex !== undefined,
          canStepTurnForward: position.nextTurnIndex !== undefined,
          latestLabel: "End",
          // The keys wait while the archive is still being opened.
          isBusy: false,
          isOffline: replayPosition === null,
          onSeekStart: () => stepReplay(jumpMove((game) => game.replaySeek(0))),
          onStep: (delta) => stepReplay(stepMove("action", delta)),
          onTurnStep: (delta) => stepReplay(stepMove("turn", delta)),
          onSeekLatest: () => stepReplay(jumpMove((game) => game.replaySeekEnd())),
          onSeek: stepReplay,
          isSeeking: isMoving || isLanding,
          onSeekRelease: () => {
            if (scrubsShowingRef.current === 0) return;
            isLandingRef.current = true;
            setIsLanding(true);
          },
          dayStarts: boundaries === null ? undefined : dayStarts(boundaries),
          hasLastKey: true,
          playback: {
            isPlaying: replayPosition?.playing ?? false,
            // The engine's own until it reports one.
            speed: replayPosition?.speed ?? 2,
            canPlay: position.index < position.total,
            onTogglePlay: () =>
              void pressPlayKey(runner, replayPosition?.playing ?? false).catch((error: unknown) =>
                console.error("The replay could not be played or paused:", error),
              ),
            onSpeed: (speed) =>
              void runner
                .replaySetSpeed(speed)
                .catch((error: unknown) => console.error("The replay's speed was not set:", error)),
          },
        };
  const day = position?.day ?? null;
  const armies = views.map((view) => view.army);
  const log =
    boundaries !== null && position !== null
      ? { boundaries, currentIndex: position.index, isBusy: replayPosition === null }
      : null;
  const seekLine = (index: number) => stepReplay(jumpMove((game) => game.replaySeek(index)));
  const mover = views.find((view) => view.army.isActive) ?? null;
  const shownError = error ?? stepError;
  // Read the file again, or retry the step that failed.
  const retry =
    error !== null
      ? onRetry
      : () => {
          const step = lastStepRef.current;
          if (step !== null) stepReplay(step);
        };
  const engineFailure = useEngineFailure(runner);
  const notice = engineFailure ? (
    <EngineFailedNotice failure={engineFailure} lost={lostOnReload} />
  ) : shownError ? (
    <ReplayFailedNotice onRetry={retry} words={shownError} />
  ) : null;
  // The phone sheet stays while it leaves, so its exit plays.
  const calculatorSheet = useLeaving(isCalculatorOpen && isCalculatorCompact ? true : null);
  const calculator =
    isCalculatorOpen || calculatorSheet.value ? (
      <BattleCalculator
        isOpen={isCalculatorOpen}
        onDismiss={() => setIsCalculatorOpen(false)}
        onRestoreFocus={focus}
        presentation={isCalculatorCompact ? "sheet" : "board"}
        roster={useGameStore.getState().playerRoster}
        runner={runner}
      />
    ) : null;

  const openCalculator = () => setIsCalculatorOpen(true);
  const flanks = pickFlanks(views, mover?.army.entry.playerId ?? null);
  const viewerTeam = teamFromId(views.find((view) => view.isViewer)?.army.entry.team);
  // The last step says how it ended, as the live match did.
  const isAtEnd = position !== null && position.total > 0 && position.index >= position.total;
  const won = isAtEnd ? (winners ?? lastStanding(views)) : [];
  const isLit = (view: ArmyView) =>
    won.length > 0 ? won.includes(view.army.entry.playerId) : view.army.isActive;
  const sayFor = (view: ArmyView | null) => {
    if (view === null || !isAtEnd) return null;
    if (won.includes(view.army.entry.playerId)) return view.isViewer ? "You won" : "Won";
    return won.length === 0 && view === flanks.near ? (heading ?? null) : null;
  };

  const near = (
    <ArmySide
      head={<DayHead back={back} day={day} />}
      isLit={flanks.near ? isLit(flanks.near) : undefined}
      isTimed={false}
      onOpen={openArmySheet}
      say={sayFor(flanks.near)}
      side="near"
      view={flanks.near}
      viewerTeam={viewerTeam}
    >
      {viewpoint ? (
        <section aria-label="Viewpoint" {...stylex.props(styles.viewpoint)}>
          {viewpoint}
        </section>
      ) : null}
    </ArmySide>
  );
  const far = (
    <ArmySide
      foot={
        isPhone ? null : (
          <HStack gap={1.5}>
            <InkIconKey
              icon={IconCalculator}
              isDisabled={isCalculatorOpen}
              label="Calculator"
              onPress={openCalculator}
            />
            <WholeMapKey isWide runner={runner} />
          </HStack>
        )
      }
      head={
        <HStack gap={0} xstyle={styles.tools}>
          {archiveKey}
          {isFullscreenEnabled ? (
            <FullscreenKey
              isFullscreen={isFullscreen}
              onEnter={enterFullscreen}
              onExit={exitFullscreen}
            />
          ) : null}
          {isPhone || downloadHref ? (
            <InkIconKey
              icon={IconMore}
              label="Replay menu"
              onPress={() => setIsMenuOpen(true)}
              xstyle={matchKeyStyles.bare}
            />
          ) : (
            <InkIconKey
              icon={IconKeyboard}
              label="Keys"
              onPress={openKeysHelp}
              xstyle={matchKeyStyles.bare}
            />
          )}
        </HStack>
      }
      isLit={flanks.far ? isLit(flanks.far) : undefined}
      isTimed={false}
      onOpen={openArmySheet}
      say={sayFor(flanks.far)}
      isCrowded={flanks.others.length > 0}
      side="far"
      view={flanks.far}
      viewerTeam={viewerTeam}
    >
      <OtherArmies onOpen={openArmySheet} viewerTeam={viewerTeam} views={flanks.others} />
      {isPhone ? null : <TileWindow />}
      {log ? (
        <TurnLog
          viewer="watcher"
          armies={armies}
          boundaries={log.boundaries}
          currentIndex={log.currentIndex}
          isDisabled={log.isBusy}
          onSeek={seekLine}
          sideSlot={flanks.far?.army.entry.playerId ?? null}
        />
      ) : null}
    </ArmySide>
  );
  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;

  return (
    <>
      <MatchFrame
        boardWidth={layout.mode === "box" ? (layout.box?.width ?? null) : null}
        dock={
          mode === "side" ? null : review ? (
            <PhoneDock factionCode={null}>
              {viewpoint ? (
                <section aria-label="Viewpoint" {...stylex.props(styles.phoneViewpoint)}>
                  {viewpoint}
                </section>
              ) : null}
              <PhoneReplayBar
                extra={
                  log ? (
                    <ReviewBarKey
                      icon={IconLog}
                      isDisabled={isLogOpen}
                      label="The day's log"
                      onPress={() => setIsLogOpen(true)}
                    />
                  ) : null
                }
                review={review}
                said={
                  log ? (
                    <LogMoment
                      viewer="watcher"
                      armies={armies}
                      boundaries={log.boundaries}
                      currentIndex={log.currentIndex}
                    />
                  ) : (
                    mover?.army.name
                  )
                }
              />
            </PhoneDock>
          ) : (
            <PhoneDock factionCode={null}>
              <WaitCell>{notice ? "" : "Loading the replay"}</WaitCell>
            </PhoneDock>
          )
        }
        far={far}
        floating={
          <PhoneBoardKeys
            back={back}
            day={day}
            isReady={isOpen}
            onMenu={() => setIsMenuOpen(true)}
            onTile={() => setIsTileSheetOpen(true)}
            runner={runner}
          />
        }
        foot={review ? <ReviewFoot review={review} /> : <Stack aria-hidden="true" />}
        fullscreenMode={fullscreenMode}
        heading={heading ?? title}
        label={title}
        mode={mode}
        moment={
          <MatchMoment
            // Its lit side and its log say whose turn it is.
            names="none"
            nameOf={nameOf}
            nearSeat={flanks.near?.army.entry.playerId ?? null}
            wordsStyle={overBoard}
          />
        }
        near={near}
        scoreline={
          <Scoreline
            flanks={flanks}
            isLit={isLit}
            isOver={won.length > 0}
            onOpen={openArmySheet}
            viewerTeam={viewerTeam}
          />
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            canvasContainerRef={canvasContainerRef}
            layout={layout}
            floating={calculator}
            notice={
              notice ?? (isImmersiveNotice ? <ImmersiveNoticeLine xstyle={styles.line} /> : null)
            }
            tableRef={tableRef}
            waiting={notice ? null : "Loading the replay"}
          />
        }
      />
      <ModalSheet isOpen={isMenuOpen} onOpenChange={setIsMenuOpen} title={title} width={360}>
        {/* Held sideways, neither army's side has room for these. */}
        {mode === "side" && viewpoint ? (
          <section aria-label="Viewpoint" {...stylex.props(styles.menuViewpoint)}>
            {viewpoint}
          </section>
        ) : null}
        {mode === "side" && log ? (
          <MenuRow
            icon={<Icon icon={IconLog} size="sm" />}
            label="The day's log"
            onClick={() => {
              setIsMenuOpen(false);
              setIsLogOpen(true);
            }}
          />
        ) : null}
        {downloadHref ? (
          <MenuRow
            icon={<Icon icon={IconDownload} size="sm" />}
            label="Download the replay"
            onClick={() => {
              setIsMenuOpen(false);
              window.location.assign(downloadHref);
            }}
          />
        ) : null}
        {isPhone ? null : (
          <MenuRow
            icon={<Icon icon={IconKeyboard} size="sm" />}
            label="Keys"
            onClick={() => {
              setIsMenuOpen(false);
              openKeysHelp();
            }}
          />
        )}
        {isPhone ? (
          <MenuRow
            icon={<Icon icon={IconCalculator} size="sm" />}
            label="Calculator"
            onClick={() => {
              setIsMenuOpen(false);
              openCalculator();
            }}
          />
        ) : null}
        {isPhone && isFullscreenEnabled ? (
          <MenuRow
            icon={<Icon icon={IconFullScreen} size="sm" />}
            label={isFullscreen ? "Exit full screen" : "Full screen"}
            onClick={() => {
              setIsMenuOpen(false);
              if (isFullscreen) exitFullscreen();
              else enterFullscreen();
            }}
          />
        ) : null}
      </ModalSheet>
      <ArmySheet
        hasMoney={isPhone || (sheetView !== flanks.near && sheetView !== flanks.far)}
        isOpen={isArmySheetOpen && sheetView !== null}
        onOpenChange={setIsArmySheetOpen}
        view={sheetView}
      />
      {log ? (
        <TurnLogSheet
          viewer="watcher"
          armies={armies}
          boundaries={log.boundaries}
          currentIndex={log.currentIndex}
          isDisabled={log.isBusy}
          isOpen={isLogOpen}
          onOpenChange={setIsLogOpen}
          onSeek={seekLine}
        />
      ) : null}
      <TileSheet isOpen={isTileSheetOpen} onOpenChange={setIsTileSheetOpen} />
      <KeysHelp board="replay" />
    </>
  );
}

const styles = stylex.create({
  // While a resize waits for the engine's next frame, the last frame keeps
  // its shape, cropped about the middle, rather than being squashed to the
  // new box. (`none` would draw it a device pixel per CSS pixel.)
  gameCanvas: {
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "cover",
    objectPosition: "center",
    imageRendering: "pixelated",
    outline: "none",
    touchAction: "none",
  },
  tools: {
    marginInlineStart: "auto",
  },
  line: {
    minBlockSize: "44px",
    paddingInline: spacingVars["--spacing-3"],
    backgroundColor: awbrnVars.ink900,
  },
  viewpoint: {
    display: { default: "grid", [flankSize.side]: "none" },
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacingVars["--spacing-1"],
  },
  menuViewpoint: {
    padding: spacingVars["--spacing-3"],
  },
  phoneViewpoint: {
    paddingBlockStart: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-3"],
  },
});
