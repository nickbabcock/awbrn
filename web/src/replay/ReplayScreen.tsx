import { Grid } from "@astryxdesign/core/Grid";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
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
import { TileLine, TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useEngineFailure } from "#/engine/runtime_context.tsx";
import { useGameStore } from "#/engine/store.ts";
import type { ReplayPositionChanged } from "#/wasm/awbrn_wasm.js";
import {
  ArmyCard,
  ArmyPlate,
  ArmySheet,
  Ledger,
  TurnOrderRow,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import {
  BATTLE_CALCULATOR_SHEET_MEDIA,
  BattleCalculator,
} from "#/matches/components/BattleCalculator.tsx";
import {
  BoardKeys,
  FirstTouchHint,
  formatScale,
  Locator,
  RailSection,
  RailView,
  useBoardFitScale,
  useOpeningView,
  useTableLayout,
  useWholeMap,
  ViewKey,
} from "#/matches/components/BoardControls.tsx";
import { BoardTable, WaitingLine } from "#/matches/components/BoardTable.tsx";
import { LogMoment, TurnLog, TurnLogSheet } from "#/matches/components/TurnLog.tsx";
import { dayStarts, type LogBoundary } from "#/matches/components/turn_log.ts";
import {
  DockKey,
  FullscreenKey,
  InkIconKey,
  MatchFrame,
  TurnLine,
  TurnStrip,
  useFullscreenEnabled,
} from "#/matches/components/MatchFrame.tsx";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { IconCalculator, IconLog } from "#/ui/icons.tsx";
import { PHONE_QUERY } from "#/ui/layout.ts";
import { KeysHelp } from "#/matches/components/KeysHelp.tsx";
import { useReplayAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";

/**
 * A replay, read back: a finished match at its own address, or an archive
 * loaded from a file.
 */
export function ReplayScreen({
  archiveKey,
  back,
  closeKey,
  error,
  heading,
  locatorSrc,
  lostOnReload,
  map,
  onRetry,
  outline,
  runner,
  title,
  viewpoint,
  viewingAs,
  views,
}: {
  /** Download (a finished match) or Load (an archive from a file). */
  archiveKey: ReactNode;
  /** The way out, on a phone's turn line. */
  back: ReactNode;
  /** The way out of an archive from a file, at the foot of the desktop's rail. */
  closeKey?: ReactNode;
  /**
   * Why the archive could not be read, or its board loaded, as the page that
   * asked for it was told.
   */
  error: string | null;
  /** What heads the page, where it is not the map's name. */
  heading?: string;
  locatorSrc: string | null;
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
  /** Whose eyes the board is drawn through, said in the strip, when the archive is fogged. */
  viewingAs?: string;
  views: ArmyView[];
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
  const isPhone = useMediaQuery(PHONE_QUERY);
  const isCalculatorCompact = useMediaQuery(BATTLE_CALCULATOR_SHEET_MEDIA);
  const isFullscreenEnabled = useFullscreenEnabled();
  const layout = useTableLayout(tableRef, map, isPhone);
  // Each archive opens afresh, though the next may share the last one's map.
  const [archiveCount, setArchiveCount] = useState(0);
  useEffect(() => {
    if (replayPosition !== null) return;
    setArchiveCount((count) => count + 1);
  }, [replayPosition]);
  useOpeningView(runner, layout, archiveCount);
  const whole = useWholeMap(runner);
  const fitScale = useBoardFitScale();
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false);
  const [isTileSheetOpen, setIsTileSheetOpen] = useState(false);
  const [isLogOpen, setIsLogOpen] = useState(false);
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
  const locator = locatorSrc ? <Locator mapName={title} runner={runner} src={locatorSrc} /> : null;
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

  // A notice takes the tile window's place, as it takes the tile row on a
  // phone. Before the table knows its mode there is no window to stand in, so
  // it takes the board's place.
  const tileNotice = notice ? <VStack xstyle={styles.columnNotice}>{notice}</VStack> : null;
  const rail = (
    <>
      {views.length <= 2 ? (
        views.map((view) => <ArmyCard isOwed={false} key={view.army.entry.playerId} view={view} />)
      ) : (
        <Ledger isOwed={false} onOpen={openArmySheet} showUnits views={views} />
      )}
      {viewpoint ? <RailSection label="Viewpoint">{viewpoint}</RailSection> : null}
      {layout.mode === "none" ? (
        <RailView locator={locator} runner={runner} tile={tileNotice ?? <TileLine hasNames />} />
      ) : null}
      {log ? (
        <TurnLog
          viewer="watcher"
          armies={armies}
          boundaries={log.boundaries}
          currentIndex={log.currentIndex}
          isDisabled={log.isBusy}
          onSeek={seekLine}
        />
      ) : null}
    </>
  );

  const plateView = mover ?? views[0] ?? null;
  const phoneArmies =
    views.length <= 2 ? (
      <Grid columns={Math.max(views.length, 1)} gap={0} xstyle={styles.plates}>
        {views.map((view) => (
          <ArmyPlate
            hasYouTag={false}
            isOwed={false}
            key={view.army.entry.playerId}
            onOpen={() => openArmySheet(view.army.entry.playerId)}
            showUnits
            view={view}
          />
        ))}
      </Grid>
    ) : (
      <>
        <TurnOrderRow isOwed={false} onOpen={openArmySheet} views={views} />
        {plateView ? (
          <ArmyPlate
            hasYouTag={false}
            isOwed={false}
            isWide
            onOpen={() => openArmySheet(plateView.army.entry.playerId)}
            showUnits
            view={plateView}
          />
        ) : null}
      </>
    );

  const tileRow = (
    <HStack align="center" gap={2} xstyle={styles.tileRow}>
      {notice ? (
        <VStack xstyle={styles.tileRowNotice}>{notice}</VStack>
      ) : isImmersiveNotice ? (
        <ImmersiveNoticeLine xstyle={styles.wholeLine} />
      ) : fitScale === null ? (
        <>
          <WaitingLine label="Loading the replay" />
          <ViewKey runner={runner} />
        </>
      ) : whole.isWhole ? (
        <>
          <HStack as="span" xstyle={styles.wholeLine}>
            <b {...stylex.props(styles.wholeScale)}>{formatScale(fitScale)}</b>
            Tap to jump, Back to the outline
          </HStack>
          <ViewKey runner={runner} />
        </>
      ) : (
        <>
          <FirstTouchHint>
            <TileLine onOpen={() => setIsTileSheetOpen(true)} />
          </FirstTouchHint>
          <ViewKey runner={runner} />
        </>
      )}
    </HStack>
  );

  const openCalculator = () => setIsCalculatorOpen(true);
  const fullscreenKey = (
    <FullscreenKey isFullscreen={isFullscreen} onEnter={enterFullscreen} onExit={exitFullscreen} />
  );
  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;

  return (
    <>
      <MatchFrame
        dock={
          review ? (
            <>
              {viewpoint ? (
                <section aria-label="Viewpoint" {...stylex.props(styles.phoneViewpoint)}>
                  {viewpoint}
                </section>
              ) : null}
              <PhoneReplayBar
                extra={
                  <>
                    {log ? (
                      <ReviewBarKey
                        icon={IconLog}
                        isDisabled={isLogOpen}
                        label="The day's log"
                        onPress={() => setIsLogOpen(true)}
                      />
                    ) : null}
                    <ReviewBarKey
                      icon={IconCalculator}
                      isDisabled={isCalculatorOpen}
                      label="Calculator"
                      onPress={openCalculator}
                    />
                  </>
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
                  ) : mover ? (
                    <HStack as="span" xstyle={styles.said}>
                      <Stack as="span" aria-hidden="true" xstyle={styles.dot} />
                      {mover.army.name}
                    </HStack>
                  ) : undefined
                }
              />
            </>
          ) : (
            <HStack gap={2} xstyle={styles.emptyDock}>
              <DockKey
                icon={IconCalculator}
                isDisabled={isCalculatorOpen}
                label="Calculator"
                onPress={openCalculator}
              />
            </HStack>
          )
        }
        foot={review ? <ReviewFoot review={review} /> : undefined}
        fullscreenMode={fullscreenMode}
        label={title}
        phoneArmies={phoneArmies}
        rail={rail}
        railFoot={
          <>
            <InkIconKey
              icon={IconCalculator}
              isDisabled={isCalculatorOpen}
              label="Calculator"
              onPress={openCalculator}
            />
            {archiveKey}
            {closeKey}
          </>
        }
        strip={
          <TurnStrip
            day={day}
            isOwed={false}
            keys={fullscreenKey}
            notice={isImmersiveNotice ? <ImmersiveNoticeLine /> : null}
            sub={viewingAs}
            title={heading ?? title}
          />
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            canvasContainerRef={canvasContainerRef}
            layout={layout}
            locator={locator}
            map={map}
            nameOf={nameOf}
            floating={calculator}
            notice={tileNotice}
            side={
              <>
                <BoardKeys runner={runner} />
                {tileNotice ?? <TileWindow />}
              </>
            }
            tableRef={tableRef}
            waiting={notice ? null : "Loading the replay"}
          />
        }
        tileRow={tileRow}
        turnLine={
          <TurnLine
            back={back}
            day={day}
            keys={
              <>
                {archiveKey}
                {isFullscreenEnabled ? fullscreenKey : null}
              </>
            }
            title={heading ?? title}
          />
        }
      />
      <ArmySheet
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
  plates: {
    display: "grid",
    backgroundColor: awbrnVars.ink900,
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  tileRow: {
    minBlockSize: matchLayout.footHeight,
    paddingBlock: spacingVars["--spacing-1-5"],
    paddingInline: spacingVars["--spacing-2"],
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
  columnNotice: {
    overflow: "hidden",
    borderRadius: radiusVars["--radius-container"],
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ink700}`,
  },
  tileRowNotice: {
    flexGrow: 1,
    minInlineSize: 0,
    marginBlock: `calc(-1 * ${spacingVars["--spacing-1-5"]})`,
    marginInline: `calc(-1 * ${spacingVars["--spacing-2"]})`,
  },
  wholeLine: {
    display: "flex",
    alignItems: "center",
    gap: awbrnVars.spacing2_5,
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: matchLayout.target,
    paddingInline: spacingVars["--spacing-3"],
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.ink850,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.small,
  },
  wholeScale: {
    color: awbrnVars.textOnInkStrong,
    fontFamily: awbrnVars.fontFigure,
    fontSize: matchType.body,
    fontWeight: 600,
  },
  said: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
  },
  dot: {
    display: "inline-block",
    inlineSize: matchLayout.movingDot,
    blockSize: matchLayout.movingDot,
    borderRadius: "50%",
    backgroundColor: awbrnVars.okOnInk,
  },
  // The dock's own ink, as the rest of the dock is.
  phoneViewpoint: {
    display: "grid",
    alignContent: "center",
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-3"],
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
  emptyDock: {
    flexGrow: 1,
    paddingBlock: awbrnVars.spacing2_5,
    paddingInline: spacingVars["--spacing-3"],
    paddingBlockEnd: `calc(${spacingVars["--spacing-3"]} + env(safe-area-inset-bottom, 0px))`,
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
});
