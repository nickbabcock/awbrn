import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useAnnounce } from "#/ui/announce.ts";
import { useMediaQuery } from "#/ui/useMediaQuery.ts";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  useCanvasCourierSurface,
  usePageBoardKeys,
  pressBoardKey,
} from "#/canvas_courier/index.ts";
import { TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import { LAB_RULE, LabKey, LabUnitsList } from "#/matches/components/UnitRules.tsx";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import {
  FlankReviewKeys,
  ReviewFoot,
  PhoneReviewBar,
  type LiveExit,
  type LiveReviewModel,
} from "#/components/StepControls.tsx";
import { BOARD_HINT } from "#/canvas_courier/host.ts";
import { layerOpen, useReviewEscape, useReviewKeys } from "#/matches/components/review_keys.ts";
import { REVIEW_BOARD_HINT } from "#/matches/components/board_announcements.ts";
import { SessionMomentAnnouncer } from "#/matches/components/SessionMomentAnnouncer.tsx";
import { reviewSaying } from "#/matches/components/session_moment.ts";
import { useTapGuard } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { clockTerms } from "#/play/terms.ts";
import { useYourTurnTitle } from "#/players/player_notifications.ts";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useActiveMatchRunner, useEngineFailure } from "#/engine/runtime_context.tsx";
import type { GameRunner, MatchBoardKey } from "#/engine/game_runner.ts";
import { useGameActions, useGameStore } from "#/engine/store.ts";
import { getFactionByCode } from "#/factions.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { matchConnection, useMatchWebSocket } from "#/matches/match_websocket.ts";
import type { MatchClockMessage } from "#/matches/match_protocol.ts";
import { previousTurnStart } from "#/matches/match_review.ts";
import { useNewVersionSaidHere } from "#/sockets/use_reconnecting_socket.ts";
import { useShallow } from "zustand/react/shallow";
import type { MatchSession } from "#/matches/match_session.ts";
import type { Viewer } from "#/matches/components/transition_summary.ts";
import {
  currentIndex,
  isReading,
  isReviewOffline,
  isTurnCameInReview,
  liveDay,
  passedOverSlot,
  REVIEW_RESTORE_FAILED,
  reviewPosition as readingPosition,
  sessionTurnLog,
  viewerType,
  type MatchSessionState,
  type ReviewSaying,
  type SeenLiveAction,
} from "#/matches/match_session_machine.ts";
import { useMatchSession, useSession } from "#/matches/use_match_session.ts";
import { installLiveDebug } from "#/matches/live_debug.ts";
import {
  outlineFallDays,
  pageSlice,
  readingLog,
  reviewKeysSlice,
} from "#/matches/match_session_slices.ts";
import {
  clockPressure,
  formatClockCountdown,
  formatClockDuration,
  formatClockFace,
  seatRemainingMs,
} from "#/matches/match_clock.ts";
import { useArmedPower } from "#/matches/components/useArmedPower.ts";
import { teamFromId } from "#/matches/teams.ts";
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
import { pickFlanks } from "#/matches/components/flanks.ts";
import { MatchMenu } from "#/matches/components/MatchMenu.tsx";
import { aimedAttack, isHeldAim } from "#/matches/components/attack_forecast.ts";
import { BoardForecast, PhoneTargets } from "#/matches/components/AttackForecast.tsx";
import { UnitActionMenu } from "#/matches/components/UnitActionMenu.tsx";
import { useBoardCover, useTargetsCover } from "#/matches/components/useBoardCover.ts";
import { menuClearance } from "#/matches/components/unload_orders.ts";
import {
  ArmySheet,
  readyPowers,
  type ArmyClock,
  type ArmyView,
} from "#/matches/components/Armies.tsx";
import { ArmySide, DayHead, OtherArmies } from "#/matches/components/Flank.tsx";
import { IdleUnits } from "#/matches/components/IdleUnits.tsx";
import { GoKey, matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { PhoneBoardKeys } from "#/matches/components/PhoneBoardKeys.tsx";
import {
  ArmedPower,
  DockPowerKey,
  DockSlots,
  DockStopKey,
  PhoneDock,
} from "#/matches/components/PhoneDock.tsx";
import { Scoreline } from "#/matches/components/Scoreline.tsx";
import {
  useOpeningView,
  useTableLayout,
  WholeMapKey,
} from "#/matches/components/BoardControls.tsx";
import { BoardTable, boardCanvasClass } from "#/matches/components/BoardTable.tsx";
import { LogMoment, TurnLog } from "#/matches/components/TurnLog.tsx";
import { whiteKey } from "#/matches/components/white_key.ts";
import { matchPlayers } from "#/matches/seat_armies.ts";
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
  DockRow,
  FullscreenKey,
  InkIconKey,
  FLANKS_MIN,
  MatchFrame,
  MatchNotice,
  NewVersionNotice,
  ReconnectKey,
  SignInKey,
  TryAgainKey,
  type MatchConnection,
  WaitCell,
  useFullscreenEnabled,
  useMatchMode,
} from "#/matches/components/MatchFrame.tsx";
import { MatchMoment } from "#/matches/components/MatchMoment.tsx";
import {
  BoardFailedNotice,
  EngineFailedNotice,
  MatchStoppedNotice,
} from "#/components/FailureNotices.tsx";
import {
  describeTurnResidue,
  readDrawnTurn,
  readinessOfTurn,
  type EndTurnAsk,
  isEndTurnAskSettled,
} from "#/matches/turn_residue.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import type { Dismissal, Tile } from "#/wasm/awbrn_wasm.js";
import { SheetArmy } from "#/ui/army.ts";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import {
  IconCalculator,
  IconFullScreen,
  IconKeyboard,
  IconMore,
  IconRefresh,
  IconReplay,
} from "#/ui/icons.tsx";
import { MenuRow, ModalSheet } from "#/ui/ModalSheet.tsx";
import { KeysHelp, openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import {
  isScrubberFocused,
  useSeenActionAnnouncer,
  useBackToLive,
  useTurnAnnouncer,
} from "#/matches/components/BoardAnnouncer.tsx";
import { matchHeadline, sayFor } from "#/matches/match_headline.ts";
import { matchMapName } from "#/matches/match_map_name.ts";
import { css } from "#styled/css";
import { Stack, VisuallyHidden } from "#styled/jsx";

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
  // The session holds the page's claim on the board, and asks for each board
  // itself, as the frame that sends it comes.
  const matchSession = useMatchSession(runner, boardKey, {
    players: livePlayers,
    isFogged: match.settings.fogEnabled,
  });
  // Taken before the page first paints, so it never shows the last match's
  // board or figures while its own connection opens, or after it fails.
  useLayoutEffect(() => matchSession.claim(), [matchSession]);
  const {
    activeSlot: activePlayerSlot,
    clock,
    falls,
    initialBoard,
    isResultOpen,
    pending,
    results,
    review: reviewState,
    socket,
    spectatorFogActive,
    turnBegan,
    viewerSlot: viewerSlotIndex,
  } = useSession(matchSession, pageSlice);
  // Where the live match stands, page and engine, for a tool in development.
  useEffect(
    () => (import.meta.env.DEV ? installLiveDebug(runner, matchSession) : undefined),
    [matchSession, runner],
  );
  const isReviewing = isReading(reviewState);
  // The host says the result with the action that made it. The page says it
  // once the board has drawn that action, such as the capture of an HQ.
  const isBoardBehind = useIsBoardBehind(matchSession, runner) && !isReviewing;
  const matchResults = isBoardBehind ? null : results;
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
  // The army the build menu speaks for. Its treasury pays for the order, and
  // its sprites are the ones the menu shows, in whatever depiction the viewer
  // has chosen for it.
  const viewerArmy = armies.find((army) => army.entry.playerId === seatSlot);
  // One account in more than one seat, as in hotseat: "your" tells none of
  // them apart, and each is named by its army in what is read back.
  const isHotseat = holdsSeveralSeats(viewerArmy?.userId ?? null, armies);
  // A watcher, or one account in several seats, has no turn of its own.
  const ownSlot = isHotseat ? null : (viewerSlotIndex ?? null);
  const sayAction = useSeenActionAnnouncer();
  const announce = useAnnounce();
  // An action is said by the name its army is called by, as the line's own
  // prefix names it: its player's, or in hotseat its own. The session says
  // it, and what it says of a reading, from the socket's frame, so each
  // reads the names of the last render.
  const onSeen = useEffectEvent((seen: SeenLiveAction) =>
    sayAction(
      seen.summary,
      seen.actorSlot === null ? null : callNameOf(armies, seen.actorSlot),
      seen.outcome,
      seen.isBoardPlaying,
      { viewer: seen.viewer, names: ownerNames(armies) },
    ),
  );
  const onReviewSaying = useEffectEvent((saying: ReviewSaying) => {
    const state = matchSession.getState();
    const words = reviewSaying(saying, state, armies, ownSlot, !isScrubberFocused());
    if (words !== null) announce(words);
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
  useEffect(
    () =>
      matchSession.bind({
        send: sendMessage,
        closeMenus: () => {
          setProductionOptions(null);
          setUnitActions(null);
        },
        announce: (seen) => onSeen(seen),
        sayReview: (saying) => onReviewSaying(saying),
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
  const tapGuard = useTapGuard(useSession(matchSession, (state) => state.reviewReturns));

  // Unknown until the board has drawn the opponent's moves: End turn, its
  // chord and its question all wait for it.
  const boardReadiness = useGameStore((state) => state.turnReadiness);
  const turnReadiness = readinessOfTurn(boardReadiness, turnBegan);
  const isPowerReady = viewerArmy !== undefined && readyPowers(viewerArmy.entry).length > 0;
  const turnResidue = describeTurnResidue(turnReadiness, isPowerReady);
  /**
   * Why the end-turn question is open: something is left to do, or the board's
   * chord asked, which is always put as a question. Null while it is closed.
   */
  const [endTurnAsk, setEndTurnAsk] = useState<EndTurnAsk | null>(null);
  const alertsOffer = useTurnAlertsOffer(isAsyncClock(match.settings.clock));

  const handleEndTurn = () => {
    if (turnReadiness === undefined || !matchSession.endTurn()) return;
    setProductionOptions(null);
    alertsOffer.offer();
  };

  /**
   * Put the question, unless the button was pressed with nothing to ask about.
   *
   * Both the button and the board's chord come through here, so the board never
   * ends a turn the button would have asked about first. The chord always
   * asks: it is two keys beside the ones that play, and easily pressed by a
   * hand that meant Enter.
   */
  const requestEndTurn = (from: "button" | "chord" | "guarded") => {
    if (turnReadiness === undefined) return;
    if (turnResidue === null && from === "button") {
      handleEndTurn();
      return;
    }
    setEndTurnAsk(from === "guarded" ? "guarded" : turnResidue === null ? "chord" : "residue");
  };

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

  // The seat spending its bank is the only one that can run out while the page
  // is open, so it sets how often every readout redraws.
  const runningRemaining = clock === null ? null : Math.max(0, clock.deadlineAt - Date.now());
  const now = useClockNow(runningRemaining);

  const turnOrder = useMemo(() => armies.map((army) => army.entry.playerId), [armies]);
  // The day each fallen army fell, where only the outline can say it. The
  // outline grows with every action, and the day it gives a fall does not,
  // so the page renders as the days change and not with each action.
  const fallDays = useSession(
    matchSession,
    useShallow((state) => outlineFallDays(state, armies, turnOrder)),
  );
  const views = armies.map((army): ArmyView => {
    const { actualFactionCode, eliminated, playerId } = army.entry;
    return {
      // One account in several seats would title every card with one
      // name: each is titled with its army, as the turn and the log say.
      army: withCallName(army, armies),
      isViewer: seatSlot === playerId,
      clock:
        matchResults === null
          ? readArmyClock(clock, playerId, now, match.settings.clock.initialMs)
          : null,
      fall: eliminated ? readFall(falls.get(playerId), fallDays[playerId] ?? null) : null,
      onFactionChange: army.hasLiveStats
        ? (factionId) => {
            const own = getFactionByCode(actualFactionCode)?.id;
            void runner
              .setPlayerDisplayFaction(playerId, factionId === own ? null : factionId)
              .catch((error) => {
                console.error("Error updating match faction depiction:", error);
              });
          }
        : undefined,
      // Somebody watching a fogged match is told no army's state either.
      isRecordOnly: isSignedOut || spectatorFogActive === true,
    };
  });

  const winners = (matchResults?.seats ?? []).flatMap(({ outcome, slotIndex }) =>
    outcome === "win" ? [slotIndex] : [],
  );
  // Read again, the match comes back finished, and this page gives way to
  // the one that replays it.
  const watchReplay = () => {
    matchSession.setResultOpen(false);
    void queryClient.invalidateQueries({ queryKey: matchKeys.detail(matchId, joinSlug) });
  };
  return (
    <SheetArmy value={viewerArmy?.entry.displayFactionCode ?? null}>
      {/* A reading of the past says each step as the replay does; out of a
          reading it follows the match quietly. Seats held alike are each
          named, the seat up now too. */}
      <SessionMomentAnnouncer armies={armies} matchSession={matchSession} viewerSlot={ownSlot} />
      <ActiveMatchScreen
        alertsOffer={alertsOffer}
        armies={armies}
        connection={connection}
        isHotseat={isHotseat}
        isTurnSpent={describeTurnResidue(boardReadiness, isPowerReady) === null}
        match={match}
        matchSession={matchSession}
        onWatchReplay={watchReplay}
        reconnect={reconnect}
        requestEndTurn={requestEndTurn}
        result={matchResults ? matchHeadline(matchResults.seats, ownSlot) : null}
        runner={runner}
        tapGuard={tapGuard}
        boardReadiness={boardReadiness}
        isTurnReadinessKnown={turnReadiness !== undefined}
        viewerArmy={viewerArmy ?? null}
        viewerSlotIndex={seatSlot}
        views={views}
        winners={winners}
      />

      {/* The one move in the game that cannot be taken back, and the only one
          the page asks about. It asks only when the turn has something left in
          it, so the question is never a habit. */}
      <EndTurnDialog
        guard={tapGuard}
        isEnding={pending.endTurn}
        isOpen={endTurnAsk !== null}
        onConfirm={() => {
          setEndTurnAsk(null);
          handleEndTurn();
        }}
        onOpenChange={(isOpen) => {
          if (!isOpen) setEndTurnAsk(null);
        }}
        residue={turnResidue ?? null}
      />

      {/* How the match ended, over the board it ended on. Watching the replay
          is what re-reads the match, and the phase it comes back with is what
          hands this page over to the review one. */}
      {matchResults ? (
        <MatchOverDialog
          armies={armies}
          isOpen={isResultOpen}
          isRated={match.pool !== null && match.void === null}
          matchId={matchId}
          nearSeat={seatSlot ?? armies[0]?.entry.playerId ?? null}
          onOpenChange={(isOpen) => matchSession.setResultOpen(isOpen)}
          onWatchReplay={watchReplay}
          results={matchResults}
          viewerSlotIndex={ownSlot}
        />
      ) : null}
    </SheetArmy>
  );
}

/**
 * Marks a turn that begins by handing the table to another seat of the same viewer. That seat
 * gets its own board, already in its turn, so the engine cannot tell.
 */
function useHandedTurns(isHotseat: boolean, seat: number | null) {
  const day = useGameStore((state) => state.playerRoster?.day ?? null);
  const active = useGameStore((state) => state.playerRoster?.activePlayerId ?? null);
  const last = useRef<{ day: number; seat: number } | null>(null);
  useEffect(() => {
    if (!isHotseat || day === null || seat === null || active !== seat) return;
    const before = last.current;
    last.current = { day, seat };
    if (before === null || before.seat === seat) return;
    const isStill = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    useGameStore.getState().actions.markMoment({
      kind: "turn",
      day,
      playerId: seat,
      newDay: day > before.day,
      lastsMs: isStill ? 1200 : 600,
    });
  }, [active, day, isHotseat, seat]);
}

/**
 * Whether the board still has actions of the live match to draw. A board that
 * failed is not waited for.
 */
function useIsBoardBehind(matchSession: MatchSession, runner: GameRunner): boolean {
  const drawn = useGameStore((state) => state.turnReadiness?.action);
  const live = useSession(matchSession, (state) => state.liveIndex);
  const hasFailed = useEngineFailure(runner) !== null;
  return !hasFailed && drawn !== undefined && live !== null && drawn < live;
}

/**
 * The model the review keys are drawn from, read from the session: made
 * again as the reading, the outline or the connection moves.
 */
function useReviewModel(matchSession: MatchSession, exit: LiveExit): LiveReviewModel {
  const { outline, review, at, total, isBusy, isOffline } = useSession(
    matchSession,
    reviewKeysSlice,
  );
  return useMemo<LiveReviewModel>(() => {
    const isReviewing = isReading(review);
    const position = readingPosition(review);
    // Before the first answer to a reading, the scrubber stands on the
    // outline, so a drag that began the reading is not cut short under the
    // pointer.
    const shown =
      total === null ? null : { index: Math.min(position?.index ?? total, total), total };
    return {
      position: shown,
      isAtLatest: !isReviewing,
      canStepBack: isReviewing ? (position?.index ?? 1) > 0 : canReadBack({ outline }),
      // In a reading the last step forward is the way back to live.
      canStepForward: isReviewing,
      canStepTurnBack:
        outline === null || at === null ? !isReviewing : previousTurnStart(outline, at) !== null,
      canStepTurnForward: isReviewing,
      isBusy,
      isOffline,
      onSeekStart: () => matchSession.seek({ index: 0, isScrub: false }),
      onStep: (delta: number) => matchSession.step("action", delta),
      onTurnStep: (delta: number) => matchSession.step("turn", delta),
      onSeekLatest: exit.onExit,
      onSeek: outline === null ? undefined : (index: number) => matchSession.scrub(index),
      isSeeking: isReviewing && review.isSeeking,
      onSeekRelease: (index: number) => matchSession.releaseScrub(index),
      dayStarts: outline === null ? undefined : dayStarts(outline),
      exit,
    };
  }, [at, exit, isBusy, isOffline, matchSession, outline, review, total]);
}

/** The review keys at the foot of the board. */
const SessionReviewFoot = memo(function SessionReviewFoot({
  exit,
  matchSession,
}: {
  exit: LiveExit;
  matchSession: MatchSession;
}) {
  return <ReviewFoot review={useReviewModel(matchSession, exit)} />;
});

/** The review keys a phone docks while it reads. */
const SessionPhoneReviewBar = memo(function SessionPhoneReviewBar({
  armies,
  exit,
  matchSession,
  viewer,
}: {
  armies: readonly MatchArmy[];
  exit: LiveExit;
  matchSession: MatchSession;
  viewer: Viewer;
}) {
  const read = useSession(matchSession, readingLog);
  return (
    <PhoneReviewBar
      review={useReviewModel(matchSession, exit)}
      said={
        <LogMoment
          armies={armies}
          boundaries={read?.boundaries ?? []}
          currentIndex={read?.currentIndex ?? 0}
          viewer={viewer}
        />
      }
    />
  );
});

/** Escape's way out of a review ({@link useReviewEscape}), rendered first. */
function ReviewEscape({
  isReviewing,
  onLeave,
  runner,
}: {
  isReviewing: boolean;
  onLeave: () => void;
  runner: GameRunner;
}) {
  useReviewEscape({
    isReviewing,
    hasUnitRead: () => useGameStore.getState().inspectedUnit !== null,
    onLetGo: () => {
      const canvas = runner.host.canvas;
      if (canvas) pressBoardKey(canvas, "Escape");
    },
    onLeave,
  });
  return null;
}

/** The review keys on the far army's side. */
function SessionFlankReviewKeys({
  children,
  exit,
  matchSession,
}: {
  children: ReactNode;
  exit: LiveExit;
  matchSession: MatchSession;
}) {
  return <FlankReviewKeys review={useReviewModel(matchSession, exit)}>{children}</FlankReviewKeys>;
}

/** The menu's way back out of a live match into a reading, on a phone. */
function SessionReviewRow({
  matchSession,
  onPress,
}: {
  matchSession: MatchSession;
  onPress: () => void;
}) {
  const canStepBack = useSession(matchSession, canReadBack);
  const isOffline = useSession(matchSession, isReviewOffline);
  if (!canStepBack) return null;
  return (
    <MenuRow
      icon={<IconReplay size={16} />}
      isDisabled={isOffline}
      label="Review earlier moments"
      onClick={() => {
        matchSession.step("action", -1);
        onPress();
      }}
    />
  );
}

/**
 * Whether a live match has a moment behind it to step back to. A match
 * nobody has played yet has nothing behind it.
 */
function canReadBack({ outline }: Pick<MatchSessionState, "outline">): boolean {
  return outline === null || outline.length > 1;
}

/**
 * The turn log, read from the session's log lines and the moment being read.
 * It renders when those move, and when the armies it names do, which the
 * engine's roster changes about once an action; the page's other renders, as
 * each tick of the clock, pass it by.
 */
const SessionTurnLog = memo(function SessionTurnLog({
  armies,
  matchSession,
  sideSlot,
  viewer,
}: {
  armies: readonly MatchArmy[];
  matchSession: MatchSession;
  sideSlot: number | null;
  viewer: Viewer;
}) {
  const told = useSession(matchSession, sessionTurnLog);
  const position = useSession(matchSession, currentIndex);
  const isRead = useSession(matchSession, (state) => isReading(state.review));
  // Live, a line waits for the board to have drawn its action: the host says
  // a whole turn at once, and the log would give away what is still to come.
  const drawn = useGameStore((state) => state.turnReadiness?.action);
  const at = isRead || position === null ? position : Math.min(position, drawn ?? position);
  const boundaries = useMemo(
    () => (told === null || at === null || isRead ? told : told.slice(0, at + 1)),
    [at, isRead, told],
  );
  // A row waits only for a connection and a board, as a step is newest wins.
  const isDisabled = useSession(matchSession, isReviewOffline);
  const skipSlot = useSession(matchSession, passedOverSlot);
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
      sideSlot={sideSlot}
      skipSlot={skipSlot}
      viewer={viewer}
    />
  );
});

/** The army as it is called in this match: {@link callName}. */
function withCallName(army: MatchArmy, armies: readonly MatchArmy[]): MatchArmy {
  const name = callName(army, armies);
  return name === army.name ? army : { ...army, name };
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
  const value = formatClockFace(remaining);
  const words = formatClockDuration(remaining);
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
      remaining <= 0 ? "Out of time" : `${words} left${isRunning ? ", running" : ""}${warning}`,
    detail,
  };
}

function ActiveMatchScreen({
  alertsOffer,
  armies,
  connection,
  isHotseat,
  isTurnSpent,
  match,
  matchSession,
  onWatchReplay,
  reconnect,
  requestEndTurn,
  result,
  runner,
  tapGuard,
  boardReadiness,
  isTurnReadinessKnown,
  viewerArmy,
  viewerSlotIndex,
  views,
  winners,
}: {
  alertsOffer: ReturnType<typeof useTurnAlertsOffer>;
  armies: MatchArmy[];
  connection: MatchConnection;
  /** One account in more than one seat: the turn passes between armies, not to "you". */
  isHotseat: boolean;
  isTurnSpent: boolean;
  match: MatchSnapshot;
  matchSession: MatchSession;
  onWatchReplay: () => void;
  reconnect: () => void;
  /** End the turn, or ask first; "guarded" is a press the {@link TapGuard} held. */
  requestEndTurn: (from: "button" | "guarded") => void;
  /** How the match ended, once it has, which heads the page in place of a turn. */
  result: string | null;
  runner: GameRunner;
  tapGuard: { current: TapGuard };
  /** What is left of the turn the board is drawing, which the match may have passed. */
  boardReadiness: ReturnType<typeof useGameStore.getState>["turnReadiness"];
  /** Whether the board has drawn up to the turn the match is on. */
  isTurnReadinessKnown: boolean;
  viewerArmy: MatchArmy | null;
  viewerSlotIndex: number | null;
  views: ArmyView[];
  /** The seats that won, once the match is over. */
  winners: readonly number[];
}) {
  const {
    activeSlot: activePlayerSlot,
    boardError,
    hasOutline,
    initialBoard,
    matchError,
    pending,
    review,
    reviewError,
    socket: { status, stopped },
    spectatorFogActive,
  } = useSession(matchSession, pageSlice);
  const reviewReturns = useSession(matchSession, (state) => state.reviewReturns);
  const isPlayer = viewerSlotIndex !== null;
  const isReviewing = isReading(review);
  const isViewerOut = viewerArmy?.entry.eliminated ?? false;
  // A fogged match has no board a watcher may read, so it offers them no
  // controls for reading one either; nor does a match a signed-out viewer
  // cannot open. The keys read the reading and the outline themselves.
  const isReviewOffered = spectatorFogActive !== true && connection !== "signedOut";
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
    canvasClassName: boardCanvasClass,
  });
  usePageBoardKeys(() => runner.host.canvas, layerOpen);
  const engineFailure = useEngineFailure(runner);
  // The phone's orders cover the board's foot while they stand; the engine
  // keeps the unit's tile above them.
  const coverBoard = useBoardCover(runner);
  // The targets in reach rise over the board's foot too, and the keys there
  // stand above them.
  const { coverByTargets, targetsRise } = useTargetsCover(canvasContainerRef, coverBoard);
  const isImmersiveNotice = useImmersiveNotice(fullscreenMode);
  const productionOptions = useGameStore((state) => state.productionOptions);
  const unitActions = useGameStore((state) => state.unitActions);
  const attackPreview = useGameStore((state) => state.attackPreview);
  const aim = aimedAttack(attackPreview);
  const inspectedUnit = useGameStore((state) => state.inspectedUnit);
  const playerRoster = useGameStore((state) => state.playerRoster);
  const day = playerRoster?.day ?? null;
  const setProductionOptions = useGameActions().setProductionOptions;
  const mode = useMatchMode();
  // A phone, upright or on its side: orders rise from its dock.
  const isPhone = mode === "phone" || mode === "side";
  // Heard by this match's socket or the player's own, and said here alone.
  const isNewVersionOut = useNewVersionSaidHere();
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
  // Only whether the tile is a Lab: the tile changes on every step of a
  // drag, and this page has no reason to draw again for each one.
  const isLabHovered = useGameStore((state) => state.hoveredTile?.terrainName === "Lab");
  const mapDims = initialBoard
    ? { width: initialBoard.map.width, height: initialBoard.map.height }
    : null;
  const layout = useTableLayout(isPhone ? tableRef : surfaceRef, mapDims, {
    beside: isPhone ? 0 : FLANKS_MIN,
    fills: isPhone,
  });
  // A board opens at the table's scale on the player's army the first time
  // it loads. A reconnect sends the same board again, which keeps the view
  // the player had, zoom and all. A turn or a return from review loads none.
  const openings = useSession(matchSession, (state) => state.boardAsk.openings);
  const isOpened = useOpeningView(runner, layout, openings);
  const { data: catalogEntry } = useQuery(
    mapCatalogEntryQueryOptions(match.mapId, match.mapRevision),
  );
  // Somebody watching a fogged match: shown the map, and no army on it.
  const isFogWatch = spectatorFogActive === true;
  // A phone has no column to open the board at a scale, so a watcher of a
  // fogged match, who has no army to open on and nothing to read up close,
  // opens on the whole map, once for each board.
  const hasBoardView = useGameStore((state) => state.boardView !== null);
  const wholeOpenedRef = useRef<number | null>(null);
  useEffect(() => {
    if (!isPhone || !isFogWatch || !hasBoardView || openings === 0) return;
    if (wholeOpenedRef.current === openings) return;
    wholeOpenedRef.current = openings;
    void runner.fitBoard().catch((error: unknown) => {
      console.error("Error showing the whole map:", error);
    });
  }, [hasBoardView, isFogWatch, isPhone, openings, runner]);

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

  const mapName = matchMapName(catalogEntry, initialBoard?.map);
  // The viewer's turn ending leaves the view where they had it, its zoom and
  // the whole map included: the engine follows the other side's moves from
  // there, and frames the army when the turn comes back only if it is out of
  // view.
  const isViewerTurn = isPlayer && viewerSlotIndex === activePlayerSlot;
  // The log's lines were made for a seat or for somebody watching, and are
  // said to the same.
  const lineViewer = viewerType({ viewerSlot: viewerSlotIndex });
  const isConnected = status === "connected";
  const mover = armies.find((army) => army.entry.playerId === activePlayerSlot) ?? null;
  const drawnTurn = readDrawnTurn({
    activeSlot: activePlayerSlot,
    boardSlot: engineFailure
      ? null
      : (armies.find((army) => army.isActive)?.entry.playerId ?? null),
    isBoardCaughtUp: isTurnReadinessKnown,
    viewerSlot: viewerSlotIndex,
  });
  const drawnMover = armies.find((army) => army.entry.playerId === drawnTurn.slot) ?? null;
  const isOwed = drawnTurn.isViewers && !isReviewing && !isViewerOut;
  // Whose units the board reads to this viewer as "yours".
  const ownSeat = yourSeat(viewerArmy ?? undefined, armies);
  const title = result
    ? result
    : isOwed && !isHotseat
      ? "Your turn"
      : drawnMover
        ? `${callName(drawnMover, armies)}'s turn`
        : (mapName ?? match.name);
  // A review heads the page with the moment being read, not the turn the
  // match is on: whose turn it is now is not what the board shows.
  const reviewed = useSession(matchSession, readingLog);
  const heading = reviewed
    ? reviewHeading(
        reviewed.boundaries,
        reviewed.currentIndex,
        (slot) => callNameOf(armies, slot),
        reviewed.total,
      )
    : title;
  const headingDay = reviewed
    ? (actionDay(reviewed.boundaries, reviewed.currentIndex) ?? day)
    : day;
  // The live turn, followed while the viewer reads too, on the host's day:
  // the board's is the moment read until the live board reaches it.
  const matchDay = useSession(matchSession, liveDay) ?? day;
  const liveTurn =
    matchDay !== null && mover !== null
      ? {
          key: String(mover.entry.playerId),
          scope: match.matchId,
          day: matchDay,
          name: callName(mover, armies),
          isViewer: isPlayer && !isHotseat && viewerSlotIndex === mover.entry.playerId,
        }
      : null;
  useTurnAnnouncer(liveTurn, isReviewing);
  useBackToLive(isReviewing, focus);
  // The tab says "Your turn" while it is theirs, read back or live; the way
  // back is lit only for a turn that came while they read. No turn is a
  // watcher's, an out seat's, or one account's in several seats.
  const isTurnTheirs = isPlayer && !isViewerOut && !isHotseat;
  useHandedTurns(isHotseat && !isReviewing, viewerSlotIndex);
  useYourTurnTitle(isViewerTurn && isTurnTheirs);
  const isTurnWaiting = useSession(matchSession, isTurnCameInReview) && isTurnTheirs;
  // The board says it is being read, after its name.
  useEffect(() => {
    runner.host.setDescription(isReviewing ? REVIEW_BOARD_HINT : BOARD_HINT);
  }, [isReviewing, runner]);
  /** Back to the match as it stands, and the board takes the keyboard. */
  const leaveReview = useCallback(() => {
    matchSession.returnToLive();
    focus();
  }, [focus, matchSession]);
  const liveExit = useMemo<LiveExit>(
    () => ({ isYourTurn: isTurnWaiting, onExit: leaveReview }),
    [isTurnWaiting, leaveReview],
  );
  useReviewKeys({
    isReviewing: isReviewing && isReviewOffered,
    onStep: (delta) => matchSession.step("action", delta),
    onLeave: leaveReview,
  });
  const factionCode = viewerArmy?.entry.displayFactionCode ?? "os";
  // A seat that may still act: not a watcher's, a fallen army's, or any once
  // the match is over.
  const isSeatPlaying = isPlayer && !isViewerOut && result === null;
  // What a Lab would open to this seat: its own bans hold with or without one.
  const seatUnitBans = match.settings.seatUnitBans?.[viewerArmy?.entry.playerId ?? -1] ?? [];
  const labUnits = (match.settings.labUnits ?? []).filter((kind) => !seatUnitBans.includes(kind));
  const labReadout =
    viewerArmy && labUnits.length > 0
      ? { units: labUnits, ownsLab: (viewerArmy.entry.stats.labs ?? 0) > 0, factionCode }
      : null;
  const [isLabSheetOpen, setIsLabSheetOpen] = useState(false);
  const endTurnTooltip = !isConnected
    ? "Reconnect to the match before ending your turn."
    : !isViewerTurn
      ? undefined
      : isReviewing
        ? "Reviewing the past: back to live to end your turn."
        : !isTurnReadinessKnown
          ? "Waiting for the board to catch up with the match."
          : undefined;
  // No order that changes the turn is given on a board it has yet to be drawn on.
  const isTurnPlayable = isConnected && drawnTurn.isPlayable && !isReviewing;
  const isLeftKnown = isOwed && boardReadiness?.action !== undefined;
  const isEndTurnUp = isConnected && isLeftKnown;
  const buildBlockedReason = isConnected ? undefined : "Reconnect to the match to send this order.";
  const activatePower = (level: ActivatablePowerLevel) => {
    if (matchSession.activatePower(level)) setProductionOptions(null);
  };
  const power = useArmedPower({
    entry: viewerArmy?.entry ?? null,
    focus,
    onActivate: isTurnPlayable ? activatePower : undefined,
    runner,
  });
  const { armed: armedPower, goKeyRef, strongest: strongestPower } = power;
  // An aim held by a press is put by the forecast and Fire, not by a menu.
  const hasOrders = unitActions !== null && !isHeldAim(unitActions.options, aim);
  const hasBuild = productionOptions?.site !== undefined;
  const isSelecting = inspectedUnit !== null && isOwed;

  // Each notice carries the way out of what failed, and stays until its cause
  // clears: there is no close key.
  const notices = (
    engineFailure
      ? [<EngineFailedNotice failure={engineFailure} key="engine" />]
      : [
          // The keys wait until the board loaded in its place opens.
          boardError && (
            <BoardFailedNotice
              failure={boardError}
              key="board"
              onRetry={() => matchSession.reloadBoard()}
            />
          ),
          // Nothing on the board says why it is empty, so this does. The
          // reading keys are not offered, for the same reason.
          isFogWatch && (
            <MatchNotice
              description="Only players see the units."
              key="fog"
              title="Fog of war"
              tone="info"
            />
          ),
          // On a phone its key is the dock's Sign in, so the notice says it
          // without a second one.
          connection === "signedOut" && (
            <MatchNotice
              action={isPhone ? undefined : <SignInKey size="notice" />}
              key="signedOut"
              title="Sign in to watch"
              tone="info"
            />
          ),
          connection === "refused" && (
            <MatchNotice
              action={<TryAgainKey onPress={reconnect} />}
              key="refused"
              title="The match could not be reached"
            />
          ),
          isNewVersionOut && <NewVersionNotice key="version" />,
          stopped !== null && stopped !== "stale" && (
            <MatchStoppedNotice key="stopped" onRetry={reconnect} stopped={stopped} />
          ),
          matchError && (
            <MatchNotice
              action={
                isConnected ? (
                  // The board is already back where it was before the order; OK
                  // gives the row back to it.
                  <Button
                    label="OK"
                    onClick={() => matchSession.dismissMatchError()}
                    variant="secondary"
                  />
                ) : (
                  <ReconnectKey onPress={reconnect} />
                )
              }
              description={matchError}
              key="order"
              title="The order was not taken"
            />
          ),
          reviewError && (
            <MatchNotice
              action={
                reviewError === REVIEW_RESTORE_FAILED || !isConnected ? (
                  <ReconnectKey onPress={reconnect} />
                ) : (
                  <Button
                    // A reading the page ended itself left the board live
                    // already; OK only puts the notice away.
                    label={isReviewing ? "Back to live" : "OK"}
                    onClick={() => matchSession.returnToLive()}
                    variant="secondary"
                  />
                )
              }
              description={reviewError}
              key="review"
              title="The match could not be read"
            />
          ),
        ]
  ).filter(Boolean);
  const notice =
    notices.length > 0 ? (
      <Stack gap="0">{notices}</Stack>
    ) : isImmersiveNotice ? (
      <ImmersiveNoticeLine css={styles.line} />
    ) : alertsOffer.isOffering ? (
      <div className={css({ display: "flex", flexDirection: "column" }, styles.line)}>
        <TurnAlertsOffer onDismiss={alertsOffer.dismiss} />
      </div>
    ) : null;

  const ownerOfFaction = (code: string) => {
    // A target carries the army its unit's seat sat in. A seat may draw its
    // army in another's colors, even those of a seat that sat in that army.
    const army = armies.find((candidate) => candidate.entry.actualFactionCode === code);
    return army ? callName(army, armies) : null;
  };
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
  ) => (
    <BuildMenu
      key={`${production.site.x},${production.site.y}`}
      disabledReason={buildBlockedReason}
      factionCode={factionCode}
      funds={viewerArmy?.entry.stats.funds ?? null}
      isOpen={isOpen}
      menu={production}
      onBuild={(unit, { x, y }) => {
        // The server remains authoritative. Close the advisory menu at once; a
        // rejection arrives through the normal websocket error message.
        if (matchSession.build({ type: "build", position: { x, y }, unit_type: unit })) {
          setProductionOptions(null);
        }
      }}
      onDismiss={() => setProductionOptions(null)}
      onRestoreFocus={focus}
      presentation={presentation}
    />
  );
  const buildMenu = hasBuild && !isPhone ? renderBuildMenu(productionOptions, "board") : null;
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
        viewerSlotIndex={viewerSlotIndex}
      />
    ) : null;

  const viewerEntry = viewerArmy?.entry ?? null;
  // The board is waited on once the match has a connection to send it.
  const waiting =
    engineFailure === null &&
    boardError === null &&
    (initialBoard !== null || connection === "connected")
      ? "Loading the board"
      : null;
  // Before then the connection is what is waited on. The table is the page's
  // largest space, and blank it reads as broken, so it shows that wait too;
  // the connection's own word (or the phone dock) is what announces it.
  const tableWaiting =
    waiting ??
    (boardError === null && connection === "connecting"
      ? "Connecting to the match"
      : boardError === null && connection === "reconnecting"
        ? "Reconnecting to the match"
        : null);

  /** Take aim at a target in reach, as a press on it does; Enter then fires. */
  const nameTarget = (target: Tile, fires = false) => {
    void runner.nameTarget(target, fires).catch((error: unknown) => {
      console.error("Error naming a target:", error);
    });
    focus();
  };
  const viewerGain = aim?.charge?.attacker;
  /** What the aimed attack gives an army: the one that fires, or the target's. */
  const gainOf = (view: ArmyView | null) => {
    if (view === null || isReviewing || aim?.charge === undefined) return undefined;
    if (view.isViewer) return viewerGain;
    const target = aim.forecast.target;
    return target.type === "unit" && target.factionCode === view.army.entry.actualFactionCode
      ? aim.charge.target
      : undefined;
  };

  const isOver = result !== null && !isReviewing;
  // A finished match lights who won it, not whose turn it was.
  const isLit = ({ army }: ArmyView) =>
    isOver ? winners.includes(army.entry.playerId) : army.entry.playerId === drawnTurn.slot;
  const flanks = pickFlanks(
    views,
    (isOver ? winners.find((slot) => slot !== viewerSlotIndex) : undefined) ??
      drawnMover?.entry.playerId ??
      null,
  );
  const viewerTeam = teamFromId(viewerEntry?.team);
  const sides = { isHotseat, isOver, isOwed, near: flanks.near, result, winners };

  const idle = isLeftKnown ? boardReadiness.idle : [];
  const showUnit = (tile: { x: number; y: number }) => {
    void runner.centerOn(tile).catch((error: unknown) => {
      console.error("Error showing a unit yet to act:", error);
    });
  };
  const freeSites = isLeftKnown ? boardReadiness.freeSites : 0;
  const pressNext = () => {
    const canvas = runner.host.canvas;
    if (canvas) pressBoardKey(canvas, "KeyE");
    focus();
  };
  const white = whiteKey({
    isPowerChosen: armedPower !== null,
    isAiming: aim !== null && !isReviewing,
    isOver,
    idleUnits: idle.length,
    freeSites,
  });
  const goKey =
    white === "usePower" ? (
      <GoKey
        hint="Enter"
        isBusy={pending.power !== undefined}
        key="go"
        label="Use power"
        onPress={power.spend}
        ref={goKeyRef}
      />
    ) : white === "fire" && aim !== null ? (
      <GoKey
        hint="Enter"
        key="fire"
        label="Fire"
        onPress={() => nameTarget(aim.target, true)}
        ref={goKeyRef}
      />
    ) : white === "watchReplay" ? (
      <GoKey key="go" label="Watch replay" onPress={onWatchReplay} ref={goKeyRef} />
    ) : white === "nextUnit" ? (
      <GoKey
        // A desk has the units themselves over the key.
        count={isPhone && !isSelecting ? idle.length : undefined}
        hint="E"
        key="go"
        label="Next unit"
        onPress={pressNext}
        ref={goKeyRef}
      />
    ) : white === "nextBase" ? (
      <GoKey hint="E" key="go" label="Next base" onPress={pressNext} ref={goKeyRef} />
    ) : null;
  const endTurnKey = (size: "flank" | "dock") => (
    <EndTurnKey
      factionCode={factionCode}
      isDisabled={!isEndTurnUp}
      isLoading={pending.endTurn || (isEndTurnUp && !isTurnPlayable)}
      isQuiet={aim !== null}
      isSpent={isTurnSpent}
      onPress={() => requestEndTurn("button")}
      size={size}
      tooltip={endTurnTooltip}
    />
  );

  const back = <BackKey label="Back to Play" to="/matches" />;
  const fullscreenKey = (
    <FullscreenKey isFullscreen={isFullscreen} onEnter={enterFullscreen} onExit={exitFullscreen} />
  );
  const calculatorKey = (
    <InkIconKey
      icon={IconCalculator}
      isDisabled={isCalculatorOpen || playerRoster === null}
      label="Calculator"
      onPress={() => setIsCalculatorOpen(true)}
      css={matchKeyStyles.bare}
    />
  );
  const near = (
    <ArmySide
      foot={
        <>
          {mode === "side" ? null : goKey}
          {isSeatPlaying ? endTurnKey("flank") : null}
        </>
      }
      gain={gainOf(flanks.near)}
      head={<DayHead back={back} day={headingDay} />}
      isLit={flanks.near ? isLit(flanks.near) : undefined}
      onOpen={openArmySheet}
      power={power}
      holdsSay={isSeatPlaying && !isHotseat}
      say={flanks.near ? sayFor(flanks.near, sides) : null}
      side="near"
      view={flanks.near}
      viewerTeam={viewerTeam}
    >
      {armedPower === null ? (
        <IdleUnits factionCode={factionCode} idle={idle} onShow={showUnit} />
      ) : null}
    </ArmySide>
  );
  const far = (
    <ArmySide
      foot={
        isPhone ? null : isReviewOffered ? (
          <SessionFlankReviewKeys exit={liveExit} matchSession={matchSession}>
            <WholeMapKey isWide={!isReviewing} runner={runner} />
          </SessionFlankReviewKeys>
        ) : (
          <WholeMapKey isWide runner={runner} />
        )
      }
      head={
        <>
          <ConnectionState status={connection} />
          {/* Every watcher is told so, in fog or not: the server sends its
              notice only for a match in fog. */}
          {viewerSlotIndex === null ? <VisuallyHidden>Watching</VisuallyHidden> : null}
          <div className={css(styles.tools)}>
            {connection === "reconnecting" ? (
              <InkIconKey
                icon={IconRefresh}
                label="Reconnect"
                onPress={reconnect}
                css={matchKeyStyles.bare}
              />
            ) : null}
            {isPhone ? null : calculatorKey}
            {isFullscreenEnabled ? fullscreenKey : null}
            <InkIconKey
              icon={IconMore}
              label="Match menu"
              onPress={() => setIsMatchMenuOpen(true)}
              css={matchKeyStyles.bare}
            />
          </div>
        </>
      }
      gain={gainOf(flanks.far)}
      isLit={flanks.far ? isLit(flanks.far) : undefined}
      onOpen={openArmySheet}
      say={flanks.far ? sayFor(flanks.far, sides) : null}
      isCrowded={flanks.others.length > 0}
      side="far"
      view={flanks.far}
      viewerTeam={viewerTeam}
    >
      <OtherArmies onOpen={openArmySheet} viewerTeam={viewerTeam} views={flanks.others} />
      {isReviewOffered && hasOutline ? (
        <SessionTurnLog
          armies={armies}
          matchSession={matchSession}
          sideSlot={flanks.far?.army.entry.playerId ?? null}
          viewer={lineViewer}
        />
      ) : null}
    </ArmySide>
  );

  const dockMain =
    goKey ??
    (drawnMover === null || result !== null || isOwed ? null : (
      <WaitCell>{callName(drawnMover, armies)}'s turn</WaitCell>
    ));
  const dockMiddle =
    armedPower !== null ? (
      <DockStopKey label="Cancel" onPress={power.letGo} />
    ) : isSelecting && !hasBuild ? (
      <DockStopKey
        // A unit only read, such as one already spent, is let go
        // rather than deselected, as its line says.
        label={inspectedUnit?.commanded ? "Deselect" : "Let go"}
        onPress={() => {
          const canvas = runner.host.canvas;
          if (canvas) pressBoardKey(canvas, "Escape");
          focus();
        }}
      />
    ) : viewerEntry && isSeatPlaying && mode !== "side" ? (
      <DockPowerKey
        entry={viewerEntry}
        onArm={strongestPower ? () => power.arm(strongestPower) : undefined}
        onOpen={() => openArmySheet(viewerEntry.playerId)}
      />
    ) : null;
  // Held sideways, the army's side has the turn and the power, so the dock
  // stands only while it has a key or a word of its own.
  const isDockBare = mode === "side" && isConnected && dockMain === null && dockMiddle === null;

  const dock =
    isReviewing && isReviewOffered ? (
      mode === "side" ? null : (
        <SessionPhoneReviewBar
          armies={armies}
          exit={liveExit}
          matchSession={matchSession}
          viewer={lineViewer}
        />
      )
    ) : isDockBare ? null : (
      <PhoneDock factionCode={viewerEntry ? factionCode : null}>
        {armedPower !== null && viewerEntry && mode !== "side" ? (
          <ArmedPower entry={viewerEntry} level={armedPower} />
        ) : null}
        {attackPreview !== null && !hasOrders && !isReviewing && armedPower === null ? (
          <PhoneTargets
            entry={viewerEntry}
            onAim={nameTarget}
            // A turned phone starts them again: what they cover is the mode's.
            key={mode}
            // Held sideways the dock is beside the board, and covers none of it.
            onCover={mode === "side" ? undefined : coverByTargets}
            ownerOf={ownerOfFaction}
            preview={attackPreview}
          />
        ) : null}
        <DockRow
          settle={{
            guard: tapGuard,
            returns: reviewReturns,
            onEndTurnAsk: () => requestEndTurn("guarded"),
          }}
        >
          {connection === "signedOut" ? (
            <SignInKey size="dock" />
          ) : !isConnected ? (
            <>
              <WaitCell>
                {connection === "reconnecting"
                  ? "Reconnecting"
                  : connection === "stopped"
                    ? "Disconnected"
                    : "Connecting"}
              </WaitCell>
              {connection === "reconnecting" ? (
                <InkIconKey icon={IconRefresh} label="Reconnect" onPress={reconnect} />
              ) : null}
            </>
          ) : (
            <DockSlots
              end={isSeatPlaying && mode !== "side" ? endTurnKey("dock") : null}
              main={dockMain}
              middle={dockMiddle}
            />
          )}
        </DockRow>
      </PhoneDock>
    );

  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;
  return (
    <>
      {/* First, so the review is the bottom of the page's Escape stack. */}
      <ReviewEscape
        isReviewing={isReviewing && isReviewOffered}
        onLeave={leaveReview}
        runner={runner}
      />
      {/* An upright phone has no armies' heads to say these in. */}
      {mode === "phone" ? (
        <VisuallyHidden>
          <ConnectionState status={connection} />
          {viewerSlotIndex === null ? "Watching" : null}
        </VisuallyHidden>
      ) : null}
      <MatchFrame
        boardWidth={layout.mode === "box" ? (layout.box?.width ?? null) : null}
        dock={dock}
        far={far}
        floating={
          <PhoneBoardKeys
            back={back}
            day={headingDay}
            isReady={hasBoardView && !hasOrders}
            lift={targetsRise}
            onMenu={() => setIsMatchMenuOpen(true)}
            onTile={() => setIsTileSheetOpen(true)}
            runner={runner}
            tileKeys={
              labReadout && isLabHovered ? (
                <LabKey lab={labReadout} onOpen={() => setIsLabSheetOpen(true)} />
              ) : null
            }
          />
        }
        foot={
          mode === "side" && isReviewing && isReviewOffered ? (
            <SessionReviewFoot exit={liveExit} matchSession={matchSession} />
          ) : undefined
        }
        fullscreenMode={fullscreenMode}
        heading={heading}
        label={match.name}
        mode={mode}
        moment={
          <MatchMoment
            // A desktop heads the side whose turn it is; a phone has no room
            // to, and in hotseat it says who takes the seat.
            names={isHotseat ? "all" : isPhone ? "own" : "none"}
            nameOf={(slot) => callNameOf(armies, slot)}
            nearSeat={flanks.near?.army.entry.playerId ?? null}
            yourSeat={isHotseat ? null : viewerSlotIndex}
          />
        }
        near={near}
        orders={isPhone ? ordersMenu : null}
        scoreline={
          <Scoreline
            flanks={flanks}
            isLit={isLit}
            isOver={isOver}
            onOpen={openArmySheet}
            viewerTeam={viewerTeam}
          />
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            canvasContainerRef={canvasContainerRef}
            isOpened={isOpened}
            layout={layout}
            floating={
              <>
                {isPhone || !isOpened ? null : <TileWindow lab={labReadout} />}
                {calculator}
              </>
            }
            notice={notice}
            overlay={
              <>
                {isPhone ? null : ordersMenu}
                {buildMenu}
                {/* A phone says it all over its dock. */}
                {isPhone || isReviewing ? null : (
                  <BoardForecast entry={viewerEntry} ownerOf={ownerOfFaction} />
                )}
              </>
            }
            tableRef={tableRef}
            yourSeat={ownSeat}
            isWaitingSaid={waiting !== null}
            waiting={tableWaiting}
          />
        }
      />
      {buildSheet.value ? renderBuildMenu(buildSheet.value, "sheet", buildSheet.isOpen) : null}

      <MatchMenu
        canResign={isSeatPlaying}
        clockTerms={clockTerms(match.settings.clock)}
        disabledReason={isConnected ? undefined : "Reconnect to the match before resigning."}
        funds={match.settings.startingFunds}
        hasFog={match.settings.fogEnabled}
        isOpen={isMatchMenuOpen}
        isResigning={pending.resign}
        mapId={match.mapId}
        mapName={mapName}
        onOpenChange={setIsMatchMenuOpen}
        onResign={() => {
          if (matchSession.resign()) setProductionOptions(null);
        }}
      >
        {isPhone ? (
          <>
            {isReviewOffered && !isReviewing ? (
              <SessionReviewRow
                matchSession={matchSession}
                onPress={() => setIsMatchMenuOpen(false)}
              />
            ) : null}
            <MenuRow
              icon={<IconCalculator size={16} />}
              label="Calculator"
              onClick={() => {
                setIsMatchMenuOpen(false);
                setIsCalculatorOpen(true);
              }}
            />
            {isFullscreenEnabled ? (
              <MenuRow
                icon={<IconFullScreen size={16} />}
                label={isFullscreen ? "Exit full screen" : "Full screen"}
                onClick={() => {
                  setIsMatchMenuOpen(false);
                  if (isFullscreen) exitFullscreen();
                  else enterFullscreen();
                }}
              />
            ) : null}
          </>
        ) : (
          <MenuRow
            icon={<IconKeyboard size={16} />}
            label="Keys"
            onClick={() => {
              setIsMatchMenuOpen(false);
              openKeysHelp();
            }}
          />
        )}
      </MatchMenu>

      <ArmySheet
        hasMoney={isPhone || (sheetView !== flanks.near && sheetView !== flanks.far)}
        isOpen={isArmySheetOpen && sheetView !== null}
        onActivate={
          sheetView?.isViewer && isTurnPlayable && pending.power === undefined
            ? activatePower
            : undefined
        }
        onOpenChange={setIsArmySheetOpen}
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
      <KeysHelp board={isReviewing && isReviewOffered ? "review" : "play"} />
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

const styles = {
  line: css.raw({
    paddingBlock: "1",
    paddingInline: "3",
    minBlockSize: "44px",
    backgroundColor: "ink.900",
  }),
  tools: css.raw({ display: "flex", gap: "0", marginInlineStart: "auto" }),
};
