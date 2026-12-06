import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Grid } from "@astryxdesign/core/Grid";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useCanvasCourierSurface, pressBoardKey } from "#/canvas_courier/index.ts";
import { TileLine, TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import { LAB_RULE, LabKey, LabUnitsList } from "#/matches/components/UnitRules.tsx";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import { ReviewFoot, PhoneReviewBar, type ReviewModel } from "#/components/StepControls.tsx";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useActiveMatchRunner } from "#/engine/runtime_context.tsx";
import type { GameRunner, MatchBoardKey } from "#/engine/game_runner.ts";
import { useGameActions, useGameStore } from "#/engine/store.ts";
import { getFactionByCode } from "#/factions.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { matchConnection, useMatchWebSocket } from "#/matches/match_websocket.ts";
import type {
  InitialBoardMessage,
  MatchClockMessage,
  MatchSocketStop,
  MatchWebSocketStatus,
} from "#/matches/match_protocol.ts";
import { nextTurnStart, previousTurnStart } from "#/matches/match_review.ts";
import { useShallow } from "zustand/react/shallow";
import type { MatchSession } from "#/matches/match_session.ts";
import type { Viewer } from "#/matches/components/transition_summary.ts";
import {
  boardToLoad,
  currentIndex,
  isReading,
  isReviewBusy,
  REVIEW_RESTORE_FAILED,
  reviewPosition as readingPosition,
  sessionTurnLog,
  viewerType,
  type MatchSessionState,
  type SeenLiveAction,
} from "#/matches/match_session_machine.ts";
import { useMatchSession, useSession } from "#/matches/use_match_session.ts";
import {
  momentSlice,
  outlineFallDays,
  pageSlice,
  readingLog,
  reviewKeysSlice,
} from "#/matches/match_session_slices.ts";
import {
  clockPressure,
  findClockPreset,
  formatClockCountdown,
  formatClockDuration,
  formatClockTerms,
  seatRemainingMs,
} from "#/matches/match_clock.ts";
import { useClockNow } from "#/matches/components/SeatClock.tsx";
import {
  buildArmies,
  callName,
  callNameOf,
  holdsSeveralSeats,
  type MatchArmy,
  ownerNames,
  recordedSeat,
  yourSeat,
} from "#/matches/match_armies.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { matchDetailQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchSnapshot } from "#/matches/schemas.ts";
import { MatchOverDialog } from "#/matches/components/MatchOverDialog.tsx";
import {
  BATTLE_CALCULATOR_SHEET_MEDIA,
  BattleCalculator,
} from "#/matches/components/BattleCalculator.tsx";
import { BuildMenu } from "#/matches/components/BuildMenu.tsx";
import { useLeaving } from "#/matches/components/useLeaving.ts";
import { plateView as pickPlateView } from "#/matches/components/plate_view.ts";
import { MatchMenu } from "#/matches/components/MatchMenu.tsx";
import { AttackPreview, DockedAttackPreview } from "#/matches/components/AttackPreview.tsx";
import { UnitActionMenu } from "#/matches/components/UnitActionMenu.tsx";
import { useBoardCover } from "#/matches/components/useBoardCover.ts";
import { menuClearance } from "#/matches/components/unload_orders.ts";
import {
  ArmedPower,
  ArmyCard,
  ArmyPlate,
  ArmySheet,
  Ledger,
  PowerKey,
  powerName,
  readyPowers,
  TurnOrderRow,
  type ArmyClock,
  type ArmyView,
  type PowerControl,
} from "#/matches/components/Armies.tsx";
import {
  BoardKeys,
  RailView,
  Locator,
  useTableLayout,
  useWholeMap,
  ViewKey,
  formatScale,
  useBoardFitScale,
  FirstTouchHint,
  useOpeningView,
} from "#/matches/components/BoardControls.tsx";
import { BoardTable, WaitingLine } from "#/matches/components/BoardTable.tsx";
import { TurnLog } from "#/matches/components/TurnLog.tsx";
import { matchPlayers } from "#/matches/seat_armies.ts";
import { useSeatedSmallMap } from "#/matches/seated_small_map.ts";
import { actionDay, dayStarts, reviewHeading } from "#/matches/components/turn_log.ts";
import type { ArmyFall } from "#/matches/components/army_falls.ts";
import { EndTurnDialog, EndTurnKey } from "#/matches/components/EndTurn.tsx";
import {
  isAsyncClock,
  TurnAlertsOffer,
  useTurnAlertsOffer,
} from "#/matches/components/TurnAlertsOffer.tsx";
import {
  ConnectionState,
  DockKey,
  DockRow,
  FullscreenKey,
  InkIconKey,
  MatchFrame,
  MatchNotice,
  ReconnectKey,
  SignInKey,
  type MatchConnection,
  StripClock,
  TurnLine,
  TurnStrip,
  WaitCell,
  WatchingTag,
  useFullscreenEnabled,
} from "#/matches/components/MatchFrame.tsx";
import { describeTurnResidue, isEndTurnAskSettled } from "#/matches/turn_residue.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import type { Dismissal, MatchPlayers, UnitKind } from "#/wasm/awbrn_wasm.js";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconCalculator, IconClose, IconMore, IconRefresh, IconReplay } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { PHONE_QUERY } from "#/ui/layout.ts";
import { KeysHelp } from "#/matches/components/KeysHelp.tsx";
import {
  useMomentAnnouncer,
  useSeenActionAnnouncer,
  useBackToLive,
  useTurnAnnouncer,
} from "#/matches/components/BoardAnnouncer.tsx";

export function MatchActivePage({
  joinSlug = null,
  matchId,
}: {
  joinSlug?: string | null;
  matchId: string;
}) {
  const { data: match } = useSuspenseQuery(matchDetailQueryOptions(matchId, joinSlug));
  const session = useAppSession();
  const queryClient = useQueryClient();
  const runner = useActiveMatchRunner();
  // This page's hold on the board, which the runner outlives: what the page
  // puts on it once it has gone, the next page's board does not take.
  const boardKey = useMemo<MatchBoardKey>(() => ({ matchId }), [matchId]);
  // Taken before the page first paints, so it never shows the last match's
  // board or figures while its own connection opens, or after it fails.
  useLayoutEffect(() => {
    runner.claimBoard(boardKey);
  }, [boardKey, runner]);
  const playerRoster = useGameStore((state) => state.playerRoster);
  const setProductionOptions = useGameStore((state) => state.actions.setProductionOptions);
  const setUnitActions = useGameStore((state) => state.actions.setUnitActions);
  const livePlayers = useMemo(() => matchPlayers(match.participants), [match.participants]);
  // The match as the socket has said it and the page has asked of it. Reading
  // an earlier moment is part of it: while the viewer reads, every position
  // comes from the host, which alone holds the log an earlier board is
  // rebuilt from, and alone can rebuild it without showing more than the fog
  // allows.
  // The page reads the slices it shows, so a change to the rest (a seek
  // settling, lines the host told) renders nothing here.
  const matchSession = useMatchSession(runner, boardKey);
  const {
    activeSlot: activePlayerSlot,
    boardError,
    clock,
    falls,
    initialBoard,
    isResultOpen,
    matchError,
    hasOutline,
    pending,
    results: matchResults,
    review: reviewState,
    reviewError,
    socket,
    spectatorFogActive,
    viewerSlot: viewerSlotIndex,
  } = useSession(matchSession, pageSlice);
  const isReviewing = isReading(reviewState);
  // Funds are in the match state the host opens with, so every army shows
  // them from the first paint rather than waiting on the engine to report.
  const openingFunds = initialBoard?.gameState?.players;
  const armies = useMemo(
    () =>
      withOpeningFunds(
        buildArmies(match.participants, playerRoster, match.settings.teams),
        openingFunds,
      ),
    [match.participants, match.settings.teams, openingFunds, playerRoster],
  );
  // The seat the match record gives this account, while the connection has
  // not said yet: the rail keeps YOU on it from the first paint. A hotseat
  // account holds several, and only the server can say which one is up.
  const userId = session?.user.id ?? null;
  const recordSeat = useMemo(
    () => recordedSeat(match.participants, userId),
    [match.participants, userId],
  );
  const seatSlot = viewerSlotIndex === undefined ? recordSeat : viewerSlotIndex;
  const sayAction = useSeenActionAnnouncer();
  // An action is said by the name its army is called by, as the line's own
  // prefix names it: its player's, or in hotseat its own. The session says
  // it from the socket's frame, so it reads the names of the last render.
  const announceRef = useRef((_seen: SeenLiveAction) => {});
  useLayoutEffect(() => {
    announceRef.current = (seen) =>
      sayAction(
        seen.summary,
        seen.actorSlot === null ? null : callNameOf(armies, seen.actorSlot),
        seen.outcome,
        seen.isBoardPlaying,
        { viewer: seen.viewer, names: ownerNames(armies) },
      );
  });
  // The server lets only a signed-in viewer onto the match, so a signed-out
  // one is asked to sign in rather than shown a connection that cannot open.
  // The socket's frames and its status both go to the session as they
  // happen, and the page reads the connection from the session alone.
  const isSignedOut = session === null;
  const { reconnect, sendMessage } = useMatchWebSocket(
    matchId,
    matchSession.receive,
    !isSignedOut,
    joinSlug,
    matchSession.setSocket,
  );
  const { status, stopped } = socket;
  useEffect(
    () =>
      matchSession.bind({
        send: sendMessage,
        closeMenus: () => {
          setProductionOptions(null);
          setUnitActions(null);
        },
        announce: (seen) => announceRef.current(seen),
      }),
    [matchSession, sendMessage, setProductionOptions, setUnitActions],
  );
  const connection = matchConnection({ isSignedOut, ...socket });
  // A session that ended elsewhere still reads as signed in here, and the
  // server refuses it: ask again, so the page can say to sign in.
  const isRefused = connection === "refused";
  useEffect(() => {
    if (isRefused) {
      void queryClient.invalidateQueries({ queryKey: sessionQueryOptions().queryKey });
    }
  }, [isRefused, queryClient]);

  useEffect(() => {
    runner.setLiveCommandHandler((command) => matchSession.order(command));
    return () => runner.setLiveCommandHandler(undefined);
  }, [matchSession, runner]);
  // The army the build menu speaks for. Its treasury pays for the order, and
  // its sprites are the ones the menu shows, in whatever depiction the viewer
  // has chosen for it.
  const viewerArmy = armies.find((army) => army.entry.playerId === seatSlot);
  // One account in more than one seat, as in hotseat: "your" tells none of
  // them apart, and each is named by its army in what is read back.
  const isHotseat = holdsSeveralSeats(viewerArmy?.userId ?? null, armies);

  const handleActivatePower = useCallback(
    (level: ActivatablePowerLevel) => {
      if (matchSession.activatePower(level)) setProductionOptions(null);
    },
    [matchSession, setProductionOptions],
  );

  /**
   * Give the match up, from wherever the player is standing in it. The menu
   * has already asked the question, so this sends the order.
   */
  const handleResign = useCallback(() => {
    if (matchSession.resign()) setProductionOptions(null);
  }, [matchSession, setProductionOptions]);

  const turnReadiness = useGameStore((state) => state.turnReadiness);
  const isPowerReady = viewerArmy !== undefined && readyPowers(viewerArmy.entry).length > 0;
  const turnResidue = describeTurnResidue(turnReadiness, isPowerReady);
  /**
   * Why the end-turn question is open: something is left to do, or the board's
   * chord asked, which is always put as a question. Null while it is closed.
   */
  const [endTurnAsk, setEndTurnAsk] = useState<"residue" | "chord" | null>(null);
  const isConfirmingEndTurn = endTurnAsk !== null;
  const setIsConfirmingEndTurn = useCallback((isOpen: boolean) => {
    if (!isOpen) setEndTurnAsk(null);
  }, []);
  const alertsOffer = useTurnAlertsOffer(isAsyncClock(match.settings.clock));
  const offerAlerts = alertsOffer.offer;

  const handleEndTurn = useCallback(() => {
    if (turnReadiness === undefined || !matchSession.endTurn()) return;
    setProductionOptions(null);
    offerAlerts();
  }, [matchSession, offerAlerts, setProductionOptions, turnReadiness]);

  /**
   * Put the question, unless the button was pressed with nothing to ask about.
   *
   * Both the button and the board's chord come through here, so the board never
   * ends a turn the button would have asked about first. The chord always
   * asks: it is two keys beside the ones that play, and easily pressed by a
   * hand that meant Enter.
   */
  const requestEndTurn = useCallback(
    (from: "button" | "chord" = "button") => {
      if (turnReadiness === undefined) {
        return;
      }
      if (turnResidue === null && from === "button") {
        handleEndTurn();
        return;
      }
      setEndTurnAsk(turnResidue === null ? "chord" : "residue");
    },
    [handleEndTurn, turnReadiness, turnResidue],
  );

  // The board keeps moving under an open question — a power activated from the
  // meter, a unit spent from the board. A question about what was left, with
  // nothing left, is one the player has already answered. A question is about
  // the turn it was put in: once that turn has passed it is put away.
  useEffect(() => {
    if (
      isEndTurnAskSettled({
        readiness: turnReadiness,
        residue: turnResidue,
        ask: endTurnAsk,
        viewerSlot: viewerSlotIndex,
        activeSlot: activePlayerSlot,
      })
    ) {
      setEndTurnAsk(null);
    }
  }, [activePlayerSlot, endTurnAsk, turnReadiness, turnResidue, viewerSlotIndex]);

  const onChordEndTurn = useEffectEvent(() => requestEndTurn("chord"));
  useEffect(() => {
    runner.setEndTurnRequestHandler(() => onChordEndTurn());
    return () => runner.setEndTurnRequestHandler(undefined);
  }, [runner]);

  const handleBuildUnit = useCallback(
    (unit: UnitKind, x: number, y: number) => {
      // The server remains authoritative. Close the advisory menu at once; a
      // rejection arrives through the normal websocket error message.
      if (matchSession.build({ type: "build", position: { x, y }, unit_type: unit })) {
        setProductionOptions(null);
      }
    },
    [matchSession, setProductionOptions],
  );

  const handleDisplayFactionChange = useCallback(
    (playerId: number, factionId: number | null) => {
      void runner.setPlayerDisplayFaction(playerId, factionId).catch((error) => {
        console.error("Error updating match faction depiction:", error);
      });
    },
    [runner],
  );

  // The seat spending its bank is the only one that can run out while the page
  // is open, so it sets how often every readout redraws.
  const runningRemaining = clock === null ? null : Math.max(0, clock.deadlineAt - Date.now());
  const now = useClockNow(runningRemaining);

  const day = playerRoster?.day ?? null;
  const landingDay = useLandingDay(day, !isReviewing && status === "connected");
  const isPlayer = seatSlot !== null;
  const isViewerOut = viewerArmy?.entry.eliminated ?? false;
  const clockInitialMs = match.settings.clock.initialMs;

  const turnOrder = useMemo(() => armies.map((army) => army.entry.playerId), [armies]);
  // The day each fallen army fell, where only the outline can say it. The
  // outline grows with every action, and the day it gives a fall does not,
  // so the page renders as the days change and not with each action.
  const fallDays = useSession(
    matchSession,
    useShallow((state) => outlineFallDays(state, armies, turnOrder)),
  );
  const views = useMemo<ArmyView[]>(
    () =>
      armies.map((army) => ({
        // One account in several seats would title every card with one
        // name: each is titled with its army, as the turn and the log say.
        army: withCallName(army, armies),
        isViewer: seatSlot === army.entry.playerId,
        clock: readArmyClock(clock, army.entry.playerId, now, clockInitialMs),
        fall: army.entry.eliminated
          ? readFall(falls.get(army.entry.playerId), fallDays[army.entry.playerId] ?? null)
          : null,
        onFactionChange: army.hasLiveStats
          ? (factionId: number) =>
              handleDisplayFactionChange(
                army.entry.playerId,
                factionId === getFactionByCode(army.entry.actualFactionCode)?.id ? null : factionId,
              )
          : undefined,
        // Somebody watching a fogged match is told no army's state either.
        isRecordOnly: isSignedOut || spectatorFogActive === true,
        isLive: !isReviewing && status === "connected",
      })),
    [
      armies,
      clock,
      clockInitialMs,
      fallDays,
      falls,
      handleDisplayFactionChange,
      isReviewing,
      isSignedOut,
      now,
      seatSlot,
      spectatorFogActive,
      status,
    ],
  );

  // A fogged match has no board a watcher may read, so it offers them no
  // controls for reading one either; nor does a match a signed-out viewer
  // cannot open. The keys read the reading and the outline themselves.
  const isReviewOffered = spectatorFogActive !== true && !isSignedOut;
  return (
    <>
      {/* A reading of the past says each step as the replay does; out of a
          reading it follows the match quietly. Seats held alike are each
          named, the seat up now too. */}
      <SessionMomentAnnouncer
        armies={armies}
        matchSession={matchSession}
        viewerSlot={isHotseat ? null : (viewerSlotIndex ?? null)}
      />
      <ActiveMatchScreen
        activatingPower={pending.power}
        boardKey={boardKey}
        activePlayerSlot={activePlayerSlot}
        armies={armies}
        alertsOffer={alertsOffer}
        boardError={boardError}
        connection={connection}
        day={day}
        initialBoard={initialBoard}
        isDayNew={landingDay !== null && landingDay === day && !isReviewing}
        isEndingTurn={pending.endTurn}
        isPlayer={isPlayer}
        isResigning={pending.resign}
        isReviewing={isReviewing}
        stopped={stopped}
        isTurnReadinessKnown={turnReadiness !== undefined}
        isTurnSpent={turnResidue === null}
        isViewerOut={isViewerOut}
        hasLog={isReviewOffered && hasOutline}
        isReviewOffered={isReviewOffered}
        match={match}
        matchError={matchError}
        onActivatePower={handleActivatePower}
        onBuildUnit={handleBuildUnit}
        onEndTurn={() => requestEndTurn("button")}
        onResign={handleResign}
        onDismissMatchError={() => matchSession.dismissMatchError()}
        onReturnToLive={() => matchSession.returnToLive()}
        players={livePlayers}
        reconnect={reconnect}
        matchSession={matchSession}
        returnDay={reviewState.phase === "live" ? reviewState.returnDay : null}
        reviewError={reviewError}
        runner={runner}
        spectatorFogActive={spectatorFogActive}
        status={status}
        turnReadiness={turnReadiness}
        viewerArmy={viewerArmy ?? null}
        viewerSlotIndex={seatSlot}
        views={views}
      />

      {/* The one move in the game that cannot be taken back, and the only one
          the page asks about. It asks only when the turn has something left in
          it, so the question is never a habit. */}
      <EndTurnDialog
        factionCode={viewerArmy?.entry.displayFactionCode ?? "os"}
        isEnding={pending.endTurn}
        isOpen={isConfirmingEndTurn}
        isPowerReady={isPowerReady}
        onConfirm={() => {
          setIsConfirmingEndTurn(false);
          handleEndTurn();
        }}
        onOpenChange={setIsConfirmingEndTurn}
        readiness={turnReadiness}
        residue={turnResidue ?? null}
      />

      {/* How the match ended, over the board it ended on. Watching the replay
          is what re-reads the match, and the phase it comes back with is what
          hands this page over to the review one. */}
      {matchResults ? (
        <MatchOverDialog
          armies={armies}
          day={day}
          isOpen={isResultOpen}
          isRated={match.pool !== null && match.void === null}
          matchId={matchId}
          onOpenChange={(isOpen) => matchSession.setResultOpen(isOpen)}
          onWatchReplay={() => {
            matchSession.setResultOpen(false);
            void queryClient.invalidateQueries({
              queryKey: matchKeys.detail(matchId, joinSlug),
            });
          }}
          results={matchResults}
          viewerSlotIndex={viewerSlotIndex ?? null}
        />
      ) : null}
    </>
  );
}

/**
 * The model the review keys are drawn from, read from the session: made
 * again as the reading, the outline or the connection moves.
 */
function useReviewModel(matchSession: MatchSession): ReviewModel {
  const { outline, review, at, isBusy } = useSession(matchSession, reviewKeysSlice);
  return useMemo<ReviewModel>(() => {
    const isReviewing = isReading(review);
    const position = readingPosition(review);
    // Before the first answer to a reading, the scrubber stands on the
    // outline, so a drag that began the reading is not cut short under the
    // pointer.
    const shown =
      position ??
      (outline === null ? null : { index: outline.length - 1, total: outline.length - 1 });
    return {
      position: shown,
      isAtLatest: !isReviewing,
      canStepBack: isReviewing
        ? (position?.index ?? 1) > 0
        : // A match nobody has played yet has nothing behind it.
          outline === null || outline.length > 1,
      canStepForward: isReviewing && (position === null || position.index < position.total),
      canStepTurnBack:
        outline === null || at === null ? !isReviewing : previousTurnStart(outline, at) !== null,
      canStepTurnForward:
        isReviewing && (outline === null || at === null || nextTurnStart(outline, at) !== null),
      latestLabel: "Live",
      isBusy,
      onSeekStart: () => matchSession.seek({ index: 0, isScrub: false }),
      onStep: (delta: number) => matchSession.step("action", delta),
      onTurnStep: (delta: number) => matchSession.step("turn", delta),
      onSeekLatest: () => matchSession.seek({ index: null, isScrub: false }),
      onSeek: outline === null ? undefined : (index: number) => matchSession.scrub(index),
      isSeeking: isReviewing && review.isSeeking,
      onSeekRelease: (index: number) => {
        // Let go at the end is back to the match as it stands. That end
        // moves, so it is named rather than counted to.
        if (shown !== null && index >= shown.total) {
          matchSession.seek({ index: null, isScrub: true });
        }
      },
      dayStarts: outline === null ? undefined : dayStarts(outline),
      hasLastKey: false,
    };
  }, [at, isBusy, matchSession, outline, review]);
}

/** The review keys at the foot of the board. */
const SessionReviewFoot = memo(function SessionReviewFoot({
  matchSession,
}: {
  matchSession: MatchSession;
}) {
  return <ReviewFoot review={useReviewModel(matchSession)} />;
});

/** The review keys a phone docks while it reads. */
const SessionPhoneReviewBar = memo(function SessionPhoneReviewBar({
  matchSession,
}: {
  matchSession: MatchSession;
}) {
  return <PhoneReviewBar review={useReviewModel(matchSession)} />;
});

/** The key that steps back out of a live match into a reading. */
const SessionReviewKey = memo(function SessionReviewKey({
  matchSession,
}: {
  matchSession: MatchSession;
}) {
  const canStepBack = useSession(matchSession, canReadBack);
  const isBusy = useSession(matchSession, isReviewBusy);
  return (
    <InkIconKey
      icon={IconReplay}
      isDisabled={isBusy || !canStepBack}
      label="Review earlier moments"
      onPress={() => matchSession.step("action", -1)}
    />
  );
});

/**
 * Whether a live match has a moment behind it to step back to. A match
 * nobody has played yet has nothing behind it.
 */
function canReadBack(state: MatchSessionState): boolean {
  return state.outline === null || state.outline.length > 1;
}

/**
 * Says where a reading of the past has got to, as the replay does. Out of a
 * reading it follows the match quietly, so the first step back is a step.
 * It reads the log and the position itself, so the page around it does not
 * render with each action.
 */
const SessionMomentAnnouncer = memo(function SessionMomentAnnouncer({
  armies,
  matchSession,
  viewerSlot,
}: {
  armies: readonly MatchArmy[];
  matchSession: MatchSession;
  viewerSlot: number | null;
}) {
  const { log, outline, at, isLive } = useSession(matchSession, momentSlice);
  const viewer = useSession(matchSession, viewerType);
  const momentIndex = isLive ? (log?.length ?? 0) - 1 : at;
  useMomentAnnouncer(
    log === null || momentIndex === null || momentIndex < 0
      ? null
      : {
          index: momentIndex,
          total: log.length - 1,
          day: log[momentIndex]?.day ?? 1,
          activePlayerId: outline?.[momentIndex]?.activeSlot ?? null,
        },
    log,
    (playerId) => callNameOf(armies, playerId),
    isLive,
    viewerSlot,
    viewer,
  );
  return null;
});

/**
 * The connection's word, read from the session alone: an action landing,
 * which renders the page around it, does not render it.
 */
const SessionConnectionState = memo(function SessionConnectionState({
  isSignedOut,
  matchSession,
}: {
  isSignedOut: boolean;
  matchSession: MatchSession;
}) {
  const connection = useSession(matchSession, (state) =>
    matchConnection({ isSignedOut, ...state.socket }),
  );
  return <ConnectionState status={connection} />;
});

/**
 * The turn log, read from the session's log lines and the moment being read.
 * It renders when those move, and when the armies it names do, which the
 * engine's roster changes about once an action; the page's other renders, as
 * each tick of the clock, pass it by.
 */
const SessionTurnLog = memo(function SessionTurnLog({
  armies,
  matchSession,
  viewer,
}: {
  armies: readonly MatchArmy[];
  matchSession: MatchSession;
  viewer: Viewer;
}) {
  const boundaries = useSession(matchSession, sessionTurnLog);
  const at = useSession(matchSession, currentIndex);
  const isDisabled = useSession(matchSession, isReviewBusy);
  // A row is read the way a step is, so the next action plays out rather
  // than being jumped to as the scrubber does.
  const onSeek = useCallback((index: number) => matchSession.readLine(index), [matchSession]);
  if (boundaries === null || at === null) return null;
  return (
    <TurnLog
      armies={armies}
      boundaries={boundaries}
      currentIndex={at}
      isDisabled={isDisabled}
      onSeek={onSeek}
      viewer={viewer}
    />
  );
});

/** How long a landing postmark keeps its landing: its two frames, and a margin. */
const POSTMARK_LANDING_MS = 400;

/** The army as it is called in this match: {@link callName}. */
function withCallName(army: MatchArmy, armies: readonly MatchArmy[]): MatchArmy {
  const name = callName(army, armies);
  return name === army.name ? army : { ...army, name };
}

/**
 * The live day that just opened, while its postmark lands.
 *
 * The day the page opened on never lands, and neither does a day read in
 * review: only a later live day than any seen before (an End turn that opens
 * a day). The landing is let go once it has played, so coming back from review
 * or reconnecting does not play it again.
 */
function useLandingDay(day: number | null, isLive: boolean): number | null {
  const latestRef = useRef<number | null>(null);
  const [landing, setLanding] = useState<number | null>(null);
  useEffect(() => {
    if (!isLive || day === null) return;
    const latest = latestRef.current;
    latestRef.current = latest === null ? day : Math.max(latest, day);
    if (latest !== null && day > latest) setLanding(day);
  }, [day, isLive]);
  useEffect(() => {
    if (landing === null) return;
    const timer = window.setTimeout(() => setLanding(null), POSTMARK_LANDING_MS);
    return () => window.clearTimeout(timer);
  }, [landing]);
  return landing;
}

/** The clock as terms: `Live 5m +2m`, `Async 7d +2d`, or the terms alone. */
function clockTerms(clock: MatchSnapshot["settings"]["clock"]): string {
  const preset = findClockPreset(clock);
  const terms = formatClockTerms(clock);
  return preset ? `${preset.name} ${terms}` : terms;
}

/**
 * How a fallen army left. The day comes from the observation the fall was
 * first seen in, or else from the outline when the outline alone can say it.
 */
function readFall(seen: ArmyFall | undefined, outlineDay: number | null): ArmyFall {
  return { day: seen?.day ?? outlineDay, reason: seen?.reason ?? null };
}

/** One seat's clock, as its army shows it. */
function readArmyClock(
  clock: MatchClockMessage | null,
  playerId: number,
  now: number,
  initialMs: number,
): ArmyClock | null {
  if (clock === null) return null;
  const remaining = seatRemainingMs(clock, playerId, now);
  const value = formatClockDuration(remaining);
  const isRunning = playerId === clock.activeSlot;
  const pressure = clockPressure(remaining, initialMs);
  const warning =
    pressure === "critical" ? ", nearly out of time" : pressure === "low" ? ", low on time" : "";
  // The running bank is named by its deadline: its exact span would be stale
  // between the readout's redraws.
  const detail =
    remaining <= 0
      ? "Out of time"
      : isRunning
        ? `Runs out ${new Date(clock.deadlineAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
        : `${formatClockCountdown(remaining)} left, not running until this army's turn`;
  return {
    value,
    isRunning,
    pressure,
    label:
      remaining <= 0 ? "Out of time" : `${value} left${isRunning ? ", running" : ""}${warning}`,
    detail,
  };
}

function ActiveMatchScreen({
  activatingPower,
  boardKey,
  activePlayerSlot,
  alertsOffer,
  armies,
  boardError,
  connection,
  day,
  initialBoard,
  isDayNew,
  isEndingTurn,
  isPlayer,
  isResigning,
  isReviewing,
  isTurnReadinessKnown,
  isTurnSpent,
  isViewerOut,
  hasLog,
  isReviewOffered,
  matchSession,
  match,
  matchError,
  onActivatePower,
  onBuildUnit,
  onEndTurn,
  onResign,
  onDismissMatchError,
  onReturnToLive,
  players,
  reconnect,
  returnDay,
  reviewError,
  runner,
  spectatorFogActive,
  status,
  stopped,
  turnReadiness,
  viewerArmy,
  viewerSlotIndex,
  views,
}: {
  activatingPower: ActivatablePowerLevel | undefined;
  boardKey: MatchBoardKey;
  activePlayerSlot: number | null;
  alertsOffer: ReturnType<typeof useTurnAlertsOffer>;
  armies: MatchArmy[];
  boardError: string | null;
  connection: MatchConnection;
  day: number | null;
  initialBoard: InitialBoardMessage | null;
  isDayNew: boolean;
  isEndingTurn: boolean;
  isPlayer: boolean;
  isResigning: boolean;
  isReviewing: boolean;
  isTurnReadinessKnown: boolean;
  isTurnSpent: boolean;
  isViewerOut: boolean;
  /** Whether the turn log is shown: the host has said the outline, and reading is offered. */
  hasLog: boolean;
  /** Whether the viewer is offered the keys that read the match's past. */
  isReviewOffered: boolean;
  /**
   * The session the parts that change with each action read their slices
   * of: the turn log, the review keys, the heading of a reading, the
   * connection's word and the board's load.
   */
  matchSession: MatchSession;
  match: MatchSnapshot;
  matchError: string | null;
  onActivatePower: (level: ActivatablePowerLevel) => void;
  onBuildUnit: (unit: UnitKind, x: number, y: number) => void;
  onEndTurn: () => void;
  onResign: () => void;
  /** Leave a reading of the past that failed, back to the match as it stands. */
  onReturnToLive: () => void;
  /** Clear a refused order's notice once the board is back where it was. */
  onDismissMatchError: () => void;
  players: MatchPlayers;
  reconnect: () => void;
  /** The live day a reading went back to, which the board may not show yet. */
  returnDay: number | null;
  reviewError: string | null;
  runner: GameRunner;
  spectatorFogActive: boolean | null;
  status: MatchWebSocketStatus;
  /** Why this tab's connection stopped for good, if it has. */
  stopped: MatchSocketStop | null;
  turnReadiness: ReturnType<typeof useGameStore.getState>["turnReadiness"];
  viewerArmy: MatchArmy | null;
  viewerSlotIndex: number | null | undefined;
  views: ArmyView[];
}) {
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
  // The phone's orders cover the board's foot while they stand; the engine
  // keeps the unit's tile above them.
  const coverBoard = useBoardCover(runner);
  const isImmersiveNotice = useImmersiveNotice(fullscreenMode);
  const playersRef = useRef(players);
  playersRef.current = players;
  const productionOptions = useGameStore((state) => state.productionOptions);
  const unitActions = useGameStore((state) => state.unitActions);
  const inspectedUnit = useGameStore((state) => state.inspectedUnit);
  const playerRoster = useGameStore((state) => state.playerRoster);
  const setProductionOptions = useGameActions().setProductionOptions;
  const isPhone = useMediaQuery(PHONE_QUERY);
  const isCalculatorCompact = useMediaQuery(BATTLE_CALCULATOR_SHEET_MEDIA);
  const isFullscreenEnabled = useFullscreenEnabled();
  const tableRef = useRef<HTMLDivElement>(null);
  const [isCalculatorOpen, setIsCalculatorOpen] = useState(false);
  const [isMatchMenuOpen, setIsMatchMenuOpen] = useState(false);
  const [isTileSheetOpen, setIsTileSheetOpen] = useState(false);
  const [sheetArmyId, setSheetArmyId] = useState<number | null>(null);
  // The army stays in the sheet while it closes, so its exit can play.
  const [isArmySheetOpen, setIsArmySheetOpen] = useState(false);
  const openArmySheet = (playerId: number) => {
    setSheetArmyId(playerId);
    setIsArmySheetOpen(true);
  };
  const [armedPower, setArmedPower] = useState<ActivatablePowerLevel | null>(null);
  // Only whether the tile is a Lab: the tile changes on every step of a
  // drag, and this page has no reason to draw again for each one.
  const isLabHovered = useGameStore((state) => state.hoveredTile?.terrainName === "Lab");
  const productionSite = productionOptions?.site;
  const mapDims = initialBoard
    ? { width: initialBoard.map.width, height: initialBoard.map.height }
    : null;
  const layout = useTableLayout(tableRef, mapDims, isPhone);
  // A board opens at the table's scale on the player's army the first time
  // it loads. A reconnect sends the same board again, which keeps the view
  // the player had, zoom and all. A turn or a return from review loads none.
  const [openings, setOpenings] = useState(0);
  useOpeningView(runner, layout, openings);
  /**
   * The board the engine holds, live or the map only, by match and map, until
   * a load fails.
   */
  const liveBoardRef = useRef<string | null>(null);
  const liveBoard = `${match.matchId}:${match.mapId}@${match.mapRevision}`;
  const whole = useWholeMap(runner);
  const fitScale = useBoardFitScale();
  const { data: catalogEntry } = useQuery(
    mapCatalogEntryQueryOptions(match.mapId, match.mapRevision),
  );
  // Each Try again loads the board afresh, from the live board as it stands.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const reloadRef = useRef(false);
  const isFogged = match.settings.fogEnabled;
  // Somebody watching a fogged match: shown the map, and no army on it.
  const isFogWatch = spectatorFogActive === true;
  // A phone has no column to open the board at a scale, so a watcher of a
  // fogged match, who has no army to open on and nothing to read up close,
  // opens on the whole map, once for each board.
  const hasBoardView = useGameStore((state) => state.boardView !== null);
  const wholeOpenedRef = useRef<number | null>(null);
  const openWhole = whole.open;
  useEffect(() => {
    if (!isPhone || !isFogWatch || !hasBoardView || openings === 0) return;
    if (wholeOpenedRef.current === openings) return;
    wholeOpenedRef.current = openings;
    openWhole();
  }, [hasBoardView, isFogWatch, isPhone, openWhole, openings]);

  useEffect(() => {
    if (!initialBoard) return;

    let canceled = false;
    void Promise.resolve()
      .then(async () => {
        if (canceled) return;
        const board = `${initialBoard.gameState ? "live" : "map"}:${liveBoard}`;
        const isAgain = liveBoardRef.current === board;
        if (initialBoard.gameState) {
          // A board loaded again after one failed is the live board as it
          // stands, every action since included: they had no board to go
          // on. What the engine still held for the failed board is in it,
          // and goes.
          const isReload = reloadRef.current;
          reloadRef.current = false;
          const live = isReload ? boardToLoad(matchSession.getState()) : null;
          if (live !== null) runner.expectBaseline(boardKey);
          await runner.loadLiveMatch(
            boardKey,
            initialBoard.map,
            playersRef.current,
            live ?? initialBoard.gameState.observation,
            isAgain,
          );
        } else if (!isAgain) {
          // No board comes with the map only for somebody watching a fogged
          // match, who sees no tile of it: the map is drawn wholly in fog. The
          // same map sent again, as after a reconnect, has nothing new to
          // draw, and the view stays as the watcher left it.
          await runner.loadMatchMap(boardKey, initialBoard.map, playersRef.current, isFogged);
        }
        liveBoardRef.current = board;
        if (canceled) return;
        // A board loaded in place of one that failed lets the keys go.
        matchSession.boardLoaded();
        if (!isAgain) setOpenings((count) => count + 1);
      })
      .catch((error: unknown) => {
        console.error("Error loading match map:", error);
        if (canceled) return;
        matchSession.boardFailed(
          error instanceof Error ? error.message : "The engine did not report a reason.",
        );
      });

    return () => {
      canceled = true;
    };
  }, [boardKey, initialBoard, isFogged, liveBoard, loadAttempt, matchSession, runner]);

  const dismissBuildMenu = useCallback(() => {
    setProductionOptions(null);
  }, [setProductionOptions]);
  // The engine owns the selection, so a dismissal is reported to it rather than
  // acted on here; it answers by closing the menu and stepping back to the unit.
  const chooseUnitAction = useCallback(
    (index: number) => {
      void runner.chooseUnitAction(index).catch((error) => {
        console.error("Error sending the chosen order:", error);
      });
    },
    [runner],
  );
  const dismissUnitActions = useCallback(
    (how: Dismissal) =>
      // A dismissal that never reached the engine left the orders open.
      runner.dismissUnitAction(how).catch((error: unknown) => {
        console.error("Error dismissing the destination menu:", error);
        return true;
      }),
    [runner],
  );
  const highlightUnitAction = useCallback(
    (index: number | null) => {
      void runner.highlightUnitAction(index).catch((error) => {
        console.error("Error lighting the order under the caret:", error);
      });
    },
    [runner],
  );

  const mapName = initialBoard?.map.metadata.name ?? catalogEntry?.name ?? null;
  const minimap = useSeatedSmallMap(
    runner,
    `${match.mapId}@${match.mapRevision}`,
    initialBoard?.map ?? null,
    players,
  );
  // The viewer's turn ending leaves the view where they had it, its zoom and
  // the whole map included: the engine follows the other side's moves from
  // there, and frames the army when the turn comes back only if it is out of
  // view.
  const isViewerTurn = isPlayer && viewerSlotIndex === activePlayerSlot;
  // The log's lines were made for a seat or for somebody watching, and are
  // said to the same.
  const lineViewer = viewerType({ viewerSlot: viewerSlotIndex });
  const isOwed = isViewerTurn && !isReviewing && !isViewerOut;
  const isConnected = status === "connected";
  const mover = armies.find((army) => army.entry.playerId === activePlayerSlot) ?? null;
  const moverView = views.find((view) => view.army.entry.playerId === activePlayerSlot) ?? null;
  // One account in more than one seat: the turn passes between armies, not
  // to "you".
  const isHotseat = holdsSeveralSeats(
    armies.find((army) => army.entry.playerId === viewerSlotIndex)?.userId ?? null,
    armies,
  );
  // Whose units the board reads to this viewer as "yours".
  const ownSeat = yourSeat(viewerArmy ?? undefined, armies);
  const title =
    isOwed && !isHotseat
      ? "Your turn"
      : mover
        ? `${callName(mover, armies)}'s turn`
        : (mapName ?? match.name);
  // A review heads the page with the moment being read, not the turn the
  // match is on: whose turn it is now is not what the board shows.
  const reviewed = useSession(matchSession, readingLog);
  const heading = reviewed
    ? reviewHeading(
        reviewed.boundaries,
        reviewed.currentIndex,
        (slot) => callNameOf(armies, slot),
        // The phone's review bar says how far in, under a heading with no room.
        !isPhone,
      )
    : title;
  const headingDay = reviewed
    ? (actionDay(reviewed.boundaries, reviewed.currentIndex) ?? day)
    : day;
  const liveTurn =
    !isReviewing && day !== null && mover !== null
      ? {
          key: String(mover.entry.playerId),
          scope: match.matchId,
          day,
          name: callName(mover, armies),
          isViewer: isPlayer && !isHotseat && viewerSlotIndex === mover.entry.playerId,
        }
      : null;
  useTurnAnnouncer(liveTurn);
  // The board still reads the moment left as the reading ends, its day
  // included, until the live board reaches it: the return says the live day.
  useBackToLive(
    isReviewing,
    isConnected,
    liveTurn && { ...liveTurn, day: returnDay ?? liveTurn.day },
    focus,
  );
  const factionCode = viewerArmy?.entry.displayFactionCode ?? "os";
  const labUnits = match.settings.labUnits ?? [];
  const labReadout =
    viewerArmy && labUnits.length > 0
      ? { units: labUnits, ownsLab: (viewerArmy.entry.stats.labs ?? 0) > 0, factionCode }
      : null;
  const [isLabSheetOpen, setIsLabSheetOpen] = useState(false);
  const endTurnTooltip = !isConnected
    ? "Reconnect to the match before ending your turn."
    : !isViewerTurn
      ? "You can end the turn when your army is active."
      : isReviewing
        ? "Reviewing the past: back to live to end your turn."
        : !isTurnReadinessKnown
          ? "Waiting for the board to report turn readiness."
          : "End turn (Ctrl+Enter)";
  const isEndTurnDisabled = !isConnected || !isViewerTurn || !isTurnReadinessKnown || isReviewing;
  const buildBlockedReason = isConnected ? undefined : "Reconnect to the match to send this order.";
  const power: PowerControl = {
    activating: activatingPower,
    onActivate: isConnected && isViewerTurn && !isReviewing ? onActivatePower : undefined,
  };
  const viewerPowers = viewerArmy && power.onActivate ? readyPowers(viewerArmy.entry) : [];
  const strongestPower = viewerPowers.at(-1);
  const hasOrders = unitActions !== null;
  const hasBuild = productionOptions !== null && productionSite !== undefined;
  const isSelecting = inspectedUnit !== null && isViewerTurn && !isReviewing;

  // An armed power is disarmed by anything that takes the dock away from it.
  useEffect(() => {
    if (viewerPowers.length === 0) setArmedPower(null);
  }, [viewerPowers.length]);

  const moverClock = moverView?.clock ?? null;
  const stripClock =
    moverClock === null ? null : (
      <StripClock
        detail={moverClock.detail}
        label={`${mover ? callName(mover, armies) : "The mover"}: ${moverClock.label}`}
        pressure={moverClock.pressure}
        value={moverClock.value}
      />
    );

  const tryAgainKey = (onPress: () => void) => (
    <Button
      icon={<Icon icon={IconRefresh} />}
      label="Try again"
      onClick={onPress}
      variant="on-ink"
    />
  );
  // Each notice carries the way out of what failed, and stays until its cause
  // clears: there is no close key.
  const notices = (
    <>
      {boardError ? (
        <MatchNotice
          action={tryAgainKey(() => {
            // The keys wait until the board loaded in its place opens.
            matchSession.reloadBoard();
            // A load that failed leaves no board to keep the view of, though
            // the engine may have taken the match before it failed.
            liveBoardRef.current = null;
            reloadRef.current = true;
            setLoadAttempt((attempt) => attempt + 1);
          })}
          description={boardError}
          title="The board could not be loaded"
        />
      ) : null}
      {isFogWatch ? (
        // Nothing on the board says why it is empty, so this does. The
        // reading keys are not offered, for the same reason.
        <MatchNotice
          description="Watchers see the map as it began, and no units. Only players can review earlier turns."
          title="Fog of war"
          tone="info"
        />
      ) : null}
      {connection === "signedOut" ? (
        // On a phone its key is the dock's Sign in, so the notice says it
        // without a second one.
        <MatchNotice
          action={isPhone ? undefined : <SignInKey size="notice" />}
          title="Sign in to watch"
          tone="info"
        />
      ) : null}
      {connection === "refused" ? (
        <MatchNotice action={tryAgainKey(reconnect)} title="The match could not be reached" />
      ) : null}
      {stopped === "superseded" ? (
        <MatchNotice
          action={tryAgainKey(reconnect)}
          description="It was closed here because it is open in too many other tabs."
          title="The match is open elsewhere"
        />
      ) : null}
      {stopped === "stale" ? (
        <MatchNotice
          action={
            <Button
              icon={<Icon icon={IconRefresh} />}
              label="Reload"
              onClick={() => window.location.reload()}
              variant="on-ink"
            />
          }
          description="Reload the page to keep playing."
          title="A new version is available"
        />
      ) : null}
      {stopped === "failed" ? (
        <MatchNotice
          action={tryAgainKey(reconnect)}
          description="The page could not show the match's last update."
          title="The match stopped updating"
        />
      ) : null}
      {matchError ? (
        <MatchNotice
          action={
            isConnected ? (
              // The board is already back where it was before the order; OK
              // gives the row back to it.
              <Button label="OK" onClick={onDismissMatchError} variant="on-ink" />
            ) : (
              <ReconnectKey onPress={reconnect} />
            )
          }
          description={matchError}
          title="The order was not taken"
        />
      ) : null}
      {reviewError ? (
        <MatchNotice
          action={
            reviewError === REVIEW_RESTORE_FAILED || !isConnected ? (
              <ReconnectKey onPress={reconnect} />
            ) : (
              <Button
                // A reading the page ended itself left the board live
                // already; OK only puts the notice away.
                label={isReviewing ? "Back to live" : "OK"}
                onClick={onReturnToLive}
                variant="on-ink"
              />
            )
          }
          description={reviewError}
          title="The match could not be read"
        />
      ) : null}
    </>
  );
  const hasNotice =
    isFogWatch ||
    connection === "signedOut" ||
    connection === "refused" ||
    stopped !== null ||
    boardError !== null ||
    matchError !== null ||
    reviewError !== null;
  const columnNotices = hasNotice ? <VStack xstyle={styles.columnNotice}>{notices}</VStack> : null;

  // Worked out by the menu from the tile's width as it is drawn, so the page
  // does not draw again on every frame of a zoom.
  const tileClearance = menuClearance;
  const ownerOfFaction = useCallback(
    (code: string) => {
      // A target carries the army its unit's seat sat in. A seat may draw its
      // army in another's colors, even those of a seat that sat in that army.
      const army = armies.find((candidate) => candidate.entry.actualFactionCode === code);
      return army ? callName(army, armies) : null;
    },
    [armies],
  );
  const orderOptions = unitActions?.options;
  const ordersClearance = useCallback(
    (tilePx: number) => menuClearance(tilePx, orderOptions),
    [orderOptions],
  );
  // A new selection is a new menu: it lands (90ms, stepped) and takes the
  // caret afresh.
  const ordersMenu = hasOrders ? (
    <UnitActionMenu
      key={unitActions.options.map((option) => option.name).join("|")}
      aim={unitActions.aim ?? undefined}
      anchor={unitActions.anchor ?? null}
      anchorClearance={ordersClearance}
      anchorTile={unitActions.destination}
      armed={unitActions.armed ?? undefined}
      attacker={unitActions.attacker ?? undefined}
      disabledReason={buildBlockedReason}
      isEnabled={buildBlockedReason === undefined}
      onChoose={chooseUnitAction}
      onDismiss={dismissUnitActions}
      onHighlight={highlightUnitAction}
      onCover={coverBoard}
      onRestoreFocus={focus}
      opensWithCaret={unitActions.opensWithCaret}
      options={unitActions.options}
      ownerOf={ownerOfFaction}
      preselected={unitActions.preselected ?? undefined}
      presentation={isPhone ? "dock" : "board"}
    />
  ) : null;
  // The phone sheet keeps its last site while it leaves, so its exit plays.
  const buildSheet = useLeaving(isPhone && hasBuild ? productionOptions : null);
  const renderBuildMenu = (
    production: NonNullable<typeof productionOptions>,
    presentation: "sheet" | "board",
    isOpen = true,
  ) => {
    const site = production.site!;
    return (
      <BuildMenu
        key={`${site.x},${site.y}`}
        anchor={production.anchor ?? null}
        anchorClearance={tileClearance}
        anchorTile={site}
        disabledReason={buildBlockedReason}
        factionCode={factionCode}
        funds={viewerArmy?.entry.stats.funds ?? null}
        isEnabled={buildBlockedReason === undefined}
        isOpen={isOpen}
        // A leaving sheet's site is gone from the engine; it takes no order.
        onBuild={(unit) => {
          if (isOpen) onBuildUnit(unit, site.x, site.y);
        }}
        onDismiss={dismissBuildMenu}
        onRestoreFocus={focus}
        options={production.options}
        presentation={presentation}
        site={site}
      />
    );
  };
  const buildMenu = hasBuild && !isPhone ? renderBuildMenu(productionOptions, "board") : null;
  const locator =
    minimap && mapName ? <Locator mapName={mapName} runner={runner} src={minimap} /> : null;
  // A notice, or the Turn alerts offer, takes the tile window's place beside
  // the orders, as it takes the tile row on a phone.
  const tileMessage =
    columnNotices ??
    (alertsOffer.isOffering ? <TurnAlertsOffer onDismiss={alertsOffer.dismiss} /> : null);
  const side = (
    <>
      <BoardKeys runner={runner} />
      {tileMessage ?? <TileWindow lab={labReadout} />}
      <DockedAttackPreview />
    </>
  );

  // The phone sheet stays while it leaves, so its exit plays.
  const calculatorSheet = useLeaving(isCalculatorOpen && isCalculatorCompact ? true : null);
  const calculator =
    isCalculatorOpen || calculatorSheet.value ? (
      <BattleCalculator
        isOpen={isCalculatorOpen}
        onDismiss={() => setIsCalculatorOpen(false)}
        onRestoreFocus={focus}
        presentation={isCalculatorCompact ? "sheet" : "board"}
        roster={playerRoster}
        runner={runner}
        viewerSlotIndex={viewerSlotIndex ?? null}
      />
    ) : null;

  // The connection is said once: in the desktop strip, a dot and its word;
  // on a phone the dock says the word, so the turn line keeps only the dot.
  const subLine = (
    <>
      {isReviewing && isPlayer && isViewerTurn && !isViewerOut ? (
        <b {...stylex.props(styles.matchName)}>Your turn waits: back to live to act</b>
      ) : title === match.name ? null : (
        <b {...stylex.props(styles.matchName)}>{match.name}</b>
      )}
      {/* Every watcher is told so, in fog or not: the server sends its
          notice only for a match in fog. A watcher's socket drops as a
          player's does, and is said the same way. */}
      <SessionConnectionState
        isSignedOut={connection === "signedOut"}
        matchSession={matchSession}
      />
      {viewerSlotIndex === null ? <WatchingTag hasFog={spectatorFogActive === true} /> : null}
    </>
  );

  // Rail: the armies, then the view block when the table has no column. The
  // ledger scrolls inside the rail, so the view block never falls below the
  // fold.
  const rail = (
    <>
      {views.length <= 2 ? (
        views.map((view) => (
          <ArmyCard
            isOwed={isOwed && view.isViewer}
            key={view.army.entry.playerId}
            onOpen={() => openArmySheet(view.army.entry.playerId)}
            power={view.isViewer ? power : undefined}
            view={view}
          />
        ))
      ) : (
        <Ledger
          isOwed={isOwed}
          onOpen={openArmySheet}
          power={power}
          showUnits={isReviewing}
          views={views}
        />
      )}
      {layout.mode === "none" ? (
        <RailView locator={locator} runner={runner} tile={tileMessage ?? <TileLine hasNames />}>
          <DockedAttackPreview />
        </RailView>
      ) : null}
      {hasLog ? (
        <SessionTurnLog armies={armies} matchSession={matchSession} viewer={lineViewer} />
      ) : null}
    </>
  );

  const railFoot = (
    <>
      <InkIconKey
        icon={IconCalculator}
        isDisabled={isCalculatorOpen}
        label="Calculator"
        onPress={() => setIsCalculatorOpen(true)}
      />
      {isPlayer && !isViewerOut ? (
        <>
          <InkIconKey
            icon={IconMore}
            isDisabled={isMatchMenuOpen}
            label="Match"
            onPress={() => setIsMatchMenuOpen(true)}
          />
          <EndTurnKey
            factionCode={factionCode}
            isDisabled={isEndTurnDisabled}
            isLoading={isEndingTurn}
            isSpent={isTurnSpent && isViewerTurn}
            onPress={onEndTurn}
            readiness={turnReadiness}
            size="rail"
            tooltip={endTurnTooltip}
          />
        </>
      ) : null}
    </>
  );

  // Phone: the army plates, or the turn-order row over one plate.
  const showUnits = isReviewing;
  const plateView = pickPlateView(views, { isReviewing, moverSlot: activePlayerSlot });
  const phoneArmies =
    views.length <= 2 ? (
      <Grid columns={Math.max(views.length, 1)} gap={0} xstyle={styles.plates}>
        {views.map((view) => (
          <ArmyPlate
            hasYouTag
            isOwed={isOwed && view.isViewer}
            key={view.army.entry.playerId}
            onOpen={() => openArmySheet(view.army.entry.playerId)}
            showUnits={showUnits}
            view={view}
          />
        ))}
      </Grid>
    ) : (
      <>
        <TurnOrderRow
          isOwed={isOwed}
          onOpen={openArmySheet}
          plateArmyId={plateView && !plateView.isRecordOnly ? plateView.army.entry.playerId : null}
          views={views}
        />
        {/* A record-only plate would repeat the stamp and name above it. */}
        {plateView && !plateView.isRecordOnly ? (
          <ArmyPlate
            hasYouTag={false}
            isOwed={false}
            isWide
            onOpen={() => openArmySheet(plateView.army.entry.playerId)}
            showUnits={showUnits}
            view={plateView}
          />
        ) : null}
      </>
    );

  const viewerEntry = viewerArmy?.entry ?? null;
  // The board is waited on once the match has a connection to send it.
  const waiting =
    boardError === null && (initialBoard !== null || connection === "connected")
      ? "Loading the board"
      : null;
  // Before then the connection is what is waited on. The table is the page's
  // largest space, and blank it reads as broken, so it shows that wait too;
  // the strip's connection state (or the phone dock) is what announces it.
  const isWaitingOnConnection = waiting === null;
  const tableWaiting =
    waiting ??
    (boardError === null && connection === "connecting"
      ? "Connecting to the match"
      : boardError === null && connection === "reconnecting"
        ? "Reconnecting to the match"
        : null);
  // Each branch keys its ViewKey alike, so a press that swaps the branch keeps
  // the one button, and its focus.
  const tileRow = (
    <HStack align="center" gap={2} xstyle={styles.tileRow}>
      {hasNotice ? (
        <VStack xstyle={styles.tileRowNotice}>{notices}</VStack>
      ) : isImmersiveNotice ? (
        <ImmersiveNoticeLine xstyle={styles.wholeLine} />
      ) : alertsOffer.isOffering ? (
        <TurnAlertsOffer onDismiss={alertsOffer.dismiss} />
      ) : fitScale === null ? (
        <>
          {waiting === null ? (
            <HStack as="span" xstyle={[styles.wholeLine, styles.idleLine]} />
          ) : (
            <WaitingLine label={waiting} />
          )}
          <ViewKey key="view" runner={runner} />
        </>
      ) : armedPower !== null && viewerEntry ? (
        <ArmedPower
          entry={viewerEntry}
          level={armedPower}
          onCancel={() => setArmedPower(null)}
          onUse={() => {
            onActivatePower(armedPower);
            setArmedPower(null);
          }}
        />
      ) : whole.isWhole ? (
        <>
          <HStack as="span" xstyle={styles.wholeLine}>
            <b {...stylex.props(styles.wholeScale)}>{formatScale(fitScale ?? 1)}</b>
            Tap to jump, Back to the outline
          </HStack>
          <ViewKey key="view" runner={runner} />
        </>
      ) : (
        <>
          <FirstTouchHint>
            <TileLine onOpen={() => setIsTileSheetOpen(true)} />
          </FirstTouchHint>
          {labReadout && isLabHovered ? (
            <LabKey lab={labReadout} onOpen={() => setIsLabSheetOpen(true)} />
          ) : null}
          <ViewKey key="view" runner={runner} />
        </>
      )}
    </HStack>
  );

  const dock =
    isReviewing && isReviewOffered ? (
      <SessionPhoneReviewBar matchSession={matchSession} />
    ) : (
      <DockRow>
        {viewerEntry && strongestPower ? (
          <PowerKey
            isArmed={armedPower !== null}
            isLoading={activatingPower !== undefined}
            label={`CO power: ${powerName(viewerEntry, strongestPower)}`}
            level={strongestPower}
            onPress={() => setArmedPower((armed) => (armed === null ? strongestPower : null))}
            size="dock"
          />
        ) : null}
        <DockKey
          icon={IconCalculator}
          isDisabled={isCalculatorOpen}
          label="Calculator"
          onPress={() => setIsCalculatorOpen(true)}
        />
        {isPlayer && !isViewerOut ? (
          <DockKey icon={IconMore} label="Match" onPress={() => setIsMatchMenuOpen(true)} />
        ) : null}
        {connection === "signedOut" ? (
          <SignInKey size="dock" />
        ) : !isConnected ? (
          <>
            <WaitCell
              line={
                connection === "reconnecting" || connection === "stopped"
                  ? connection
                  : "connecting"
              }
              name={
                connection === "reconnecting"
                  ? "Reconnecting"
                  : connection === "stopped"
                    ? "Disconnected"
                    : "Connecting"
              }
            />
            {/* A dock key, so the word "Reconnecting" keeps its room at 390px. */}
            {connection === "reconnecting" ? (
              <DockKey icon={IconRefresh} label="Reconnect" onPress={reconnect} />
            ) : null}
          </>
        ) : isPlayer && !isViewerOut && isViewerTurn ? (
          isSelecting && !hasBuild ? (
            <DockKey
              icon={IconClose}
              // A unit only read, such as one already spent, is let go rather
              // than deselected, as its line says.
              label={inspectedUnit?.commanded ? "Deselect" : "Let go"}
              onPress={() => {
                const canvas = runner.host.canvas;
                if (canvas) pressBoardKey(canvas, "Escape");
                // The key goes with the unit, and End turn takes its place:
                // the board takes the keyboard back, as the orders' Close does.
                focus();
              }}
            />
          ) : (
            <EndTurnKey
              factionCode={factionCode}
              isDisabled={isEndTurnDisabled}
              isLoading={isEndingTurn}
              isSpent={isTurnSpent}
              onPress={onEndTurn}
              readiness={turnReadiness}
              size="dock"
              tooltip={endTurnTooltip}
            />
          )
        ) : mover ? (
          <WaitCell
            clock={
              moverClock ? (
                <StripClock
                  detail={moverClock.detail}
                  label={moverClock.label}
                  pressure={moverClock.pressure}
                  value={moverClock.value}
                />
              ) : undefined
            }
            name={callName(mover, armies)}
          />
        ) : null}
      </DockRow>
    );

  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;
  const fullscreenKey = (
    <FullscreenKey isFullscreen={isFullscreen} onEnter={enterFullscreen} onExit={exitFullscreen} />
  );

  return (
    <>
      <MatchFrame
        dock={dock}
        orders={isPhone ? ordersMenu : null}
        foot={isReviewOffered ? <SessionReviewFoot matchSession={matchSession} /> : undefined}
        fullscreenMode={fullscreenMode}
        label={match.name}
        phoneArmies={phoneArmies}
        rail={rail}
        railFoot={railFoot}
        strip={
          <TurnStrip
            clock={stripClock}
            day={headingDay}
            isDayNew={isDayNew}
            isLive={!isReviewing}
            isOwed={isOwed}
            keys={
              <>
                {connection === "reconnecting" ? <ReconnectKey onPress={reconnect} /> : null}
                {fullscreenKey}
              </>
            }
            sub={
              <>
                {subLine}
                {isImmersiveNotice ? <ImmersiveNoticeLine /> : null}
              </>
            }
            title={heading}
          />
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            runner={runner}
            canvasContainerRef={canvasContainerRef}
            layout={layout}
            locator={locator}
            map={mapDims}
            nameOf={(slot) => callNameOf(armies, slot)}
            floating={calculator}
            notice={columnNotices}
            overlay={
              <>
                {isPhone ? null : ordersMenu}
                {buildMenu}
                {/* A phone has no column to dock the forecast in, so it stands
                    beside the target, as the planner's does. */}
                {isPhone ? <AttackPreview surfaceRef={canvasContainerRef} /> : null}
              </>
            }
            side={side}
            tableRef={tableRef}
            yourSeat={ownSeat}
            isWaitingSaid={!isWaitingOnConnection}
            waiting={tableWaiting}
          />
        }
        tileRow={tileRow}
        turnLine={
          <TurnLine
            back={<BackKey label="Back to Play" to="/matches" />}
            day={headingDay}
            isDayNew={isDayNew}
            isTitleDim={!isOwed && isPlayer}
            keys={
              <>
                {isReviewOffered && !isReviewing ? (
                  <SessionReviewKey matchSession={matchSession} />
                ) : null}
                {isFullscreenEnabled ? fullscreenKey : null}
              </>
            }
            sub={subLine}
            title={heading}
          />
        }
      />
      {buildSheet.value?.site
        ? renderBuildMenu(buildSheet.value, "sheet", buildSheet.isOpen)
        : null}

      <MatchMenu
        canResign={isPlayer && !isViewerOut}
        clockTerms={clockTerms(match.settings.clock)}
        disabledReason={isConnected ? undefined : "Reconnect to the match before resigning."}
        funds={match.settings.startingFunds}
        hasFog={match.settings.fogEnabled}
        isOpen={isMatchMenuOpen}
        isResigning={isResigning}
        mapId={match.mapId}
        mapName={mapName}
        onOpenChange={setIsMatchMenuOpen}
        onResign={onResign}
      />

      <ArmySheet
        isOpen={isArmySheetOpen && sheetView !== null}
        onOpenChange={setIsArmySheetOpen}
        power={sheetView?.isViewer ? power : undefined}
        view={sheetView}
      />

      <TileSheet isOpen={isTileSheetOpen} onOpenChange={setIsTileSheetOpen} />

      {labReadout ? (
        <ModalSheet
          isOpen={isLabSheetOpen}
          onOpenChange={setIsLabSheetOpen}
          title={labReadout.ownsLab ? "Lab units" : `Lab units · ${LAB_RULE}`}
        >
          <LabUnitsList lab={labReadout} />
        </ModalSheet>
      ) : null}
      <KeysHelp board="play" />
    </>
  );
}

/**
 * Fill the funds of armies the engine has not reported on yet from the match
 * state the host opened with.
 */
function withOpeningFunds(
  armies: MatchArmy[],
  players: readonly { slotIndex: number; funds: number | null }[] | undefined,
): MatchArmy[] {
  if (!players) return armies;
  return armies.map((army) => {
    if (army.hasLiveStats || army.entry.stats.funds !== undefined) return army;
    const funds = players.find((player) => player.slotIndex === army.entry.playerId)?.funds;
    if (funds == null) return army;
    return { ...army, entry: { ...army.entry, stats: { ...army.entry.stats, funds } } };
  });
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
  matchName: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: awbrnVars.textOnInk,
    fontWeight: 650,
  },
  plates: {
    display: "grid",
    backgroundColor: awbrnVars.ink900,
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  tileRow: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    minBlockSize: matchLayout.footHeight,
    paddingBlock: spacingVars["--spacing-1-5"],
    paddingInline: spacingVars["--spacing-2"],
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
  /** A notice in the tile window's place: the window's frame, on ink. */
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
  /** The tile row's place, held empty while the match is not connected. */
  idleLine: {
    backgroundColor: "transparent",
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
});
