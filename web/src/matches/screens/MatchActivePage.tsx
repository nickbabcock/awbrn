import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Grid } from "@astryxdesign/core/Grid";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCanvasCourierSurface, pressBoardKey } from "#/canvas_courier/index.ts";
import { TileDetails, TileLine, TileWindow } from "#/components/TileInfoBar.tsx";
import { LAB_RULE, LabKey, LabUnitsList } from "#/matches/components/UnitRules.tsx";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import { ReviewFoot, PhoneReviewBar, type ReviewModel } from "#/components/StepControls.tsx";
import { useLatestSeek, type LatestSeekOptions } from "#/components/latest_seek.ts";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useActiveMatchRunner } from "#/engine/runtime_context.tsx";
import type { GameRunner, MatchBoardKey } from "#/engine/game_runner.ts";
import { useGameActions, useGameStore } from "#/engine/store.ts";
import type { LiveMatchPlayer } from "#/engine/worker_module.ts";
import { getFactionByCode } from "#/factions.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { useMatchWebSocket, type MatchWebSocketStatus } from "#/matches/match_websocket.ts";
import type {
  InitialBoardMessage,
  MatchResults,
  MatchClockMessage,
  MatchWebSocketMessage,
  ReviewBoundary,
} from "#/matches/match_protocol.ts";
import { REVIEW_REFUSED, reviewedObservation } from "#/matches/match_protocol.ts";
import {
  handBoardBack,
  liveActiveSlot,
  movesOutline,
  nextTurnStart,
  previousTurnStart,
  stepTarget,
} from "#/matches/match_review.ts";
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
import { seatArmyIds } from "#/matches/seat_armies.ts";
import { useSeatedSmallMap } from "#/matches/seated_small_map.ts";
import { logLines, MAX_SUMMARY_SPAN, type SeenLine } from "#/matches/seat_summaries.ts";
import {
  actionDay,
  dayLines,
  dayStarts,
  reviewHeading,
  turnLogBoundaries,
  withSeenActions,
  type ActionSummary,
  type LogBoundary,
} from "#/matches/components/turn_log.ts";
import { fallDayFromOutline, recordFalls, type ArmyFall } from "#/matches/components/army_falls.ts";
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
import type { Dismissal, Observation, UnitKind } from "#/wasm/awbrn_wasm.js";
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
import {
  nameSummaryOwner,
  SEAT,
  seenActionOutcome,
  seenActionSummary,
  type SeenAction,
  type Viewer,
} from "#/matches/components/transition_summary.ts";

/** Said when a question about the past could not be put to the host at all. */
const REVIEW_UNREACHABLE = "The match could not be read because the connection is not open.";
/** Said when the board could not be put back after a reading; a reconnect rebuilds it. */
const REVIEW_RESTORE_FAILED = "The live board could not be restored. Reconnect to catch up.";

/**
 * One boundary asked of the host, `null` being the match as it stands. A
 * scrubbed one is passed over rather than watched, so even the action after
 * the board's own is shown as a position.
 */
interface ReviewSeek {
  index: number | null;
  isScrub: boolean;
}

/**
 * The host's answers wait mostly on the trip rather than the work, so a drag
 * keeps a few moments out at once and is shown more of what it crosses. A
 * step, the log and the way back to live go one at a time, so each answer is
 * read as the question it belongs to.
 */
const REVIEW_SEEKS: LatestSeekOptions<ReviewSeek> = {
  isSame: (a, b) => a.index === b.index && a.isScrub === b.isScrub,
  window: 3,
  overlaps: (seek) => seek.isScrub && seek.index !== null,
};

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
  const livePlayers = useMemo<LiveMatchPlayer[]>(
    () =>
      match.participants.map((participant) => ({
        playerId: participant.slotIndex,
        factionId: participant.factionId,
      })),
    [match.participants],
  );
  // Reading an earlier moment of the match. The board is the engine's either
  // way; what changes is who says what goes on it. While the viewer is
  // reading, every position comes from the host, because only the host holds
  // the log an earlier board is rebuilt from — and only the host can rebuild
  // it without showing the viewer more than the fog allows.
  const [reviewOutline, setReviewOutline] = useState<ReviewBoundary[] | null>(null);
  /**
   * What each action was, where this page was shown it: as it landed, or as
   * a step of a reading played it. The outline says only who acted, so the
   * log says what for these and who for the rest.
   */
  const [seenActions, setSeenActions] = useState<ReadonlyMap<number, SeenLine>>(() => new Map());
  /**
   * What each action was, as the host says this seat was shown it: the lines
   * of a day the page was not open for. What the page saw itself comes first.
   */
  const [toldActions, setToldActions] = useState<ReadonlyMap<number, ActionSummary>>(
    () => new Map(),
  );
  /** The actions the host has been asked about on this connection. */
  const toldAskedRef = useRef(new Set<number>());
  /** How many of those questions the host has answered, which asks the next. */
  const [toldAnswers, setToldAnswers] = useState(0);
  /**
   * The boundary the match stands at, counted on from the last outline as
   * each action lands; null until an outline has said. Actions counted this
   * way wait in `uncountedRef` until the next outline agrees with the count.
   */
  const liveTipRef = useRef<number | null>(null);
  const uncountedRef = useRef<number[]>([]);
  const turnLog = useMemo(
    () =>
      reviewOutline === null
        ? null
        : withSeenActions(turnLogBoundaries(reviewOutline), logLines(seenActions, toldActions)),
    [reviewOutline, seenActions, toldActions],
  );
  const [reviewPosition, setReviewPosition] = useState<{ index: number; total: number } | null>(
    null,
  );
  const [isReviewing, setIsReviewing] = useState(false);
  /**
   * The day of the live board the last reading went back to. Until that board
   * reaches the engine, the roster it reports is still the moment left.
   */
  const [returnDay, setReturnDay] = useState<number | null>(null);
  const [isReviewBusy, setIsReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  /** True while the answer on its way back is the one that ends the reading. */
  const returningToLiveRef = useRef(false);
  /**
   * A turn step asked for before the outline arrived.
   *
   * Where a turn begins is a fact about the whole match, and the outline is
   * what holds it. A viewer who reaches for a turn before anything has been
   * asked of the host gets the outline fetched under them and the step taken
   * when it lands, rather than a key that does nothing the first time.
   */
  const pendingStepRef = useRef<{ kind: "action" | "turn"; delta: number } | null>(null);
  /**
   * The outline is asked for as soon as the match is open, so the scrubber has
   * its day ticks and the rail its log before anybody reaches back. Each move
   * the match makes bumps the revision, and the outline held is fresh only
   * while it answers the latest one: a step is never spelled against an
   * outline that ends before the match does.
   */
  const [outlineRevision, setOutlineRevision] = useState(0);
  const [outlineAnswered, setOutlineAnswered] = useState<number | null>(null);
  const outlineAskedRef = useRef<number | null>(null);
  /** What the engine has been told, read from inside callbacks and effects. */
  const isReviewingRef = useRef(false);
  /**
   * Whether this reading has put a moment on the board yet. Until it has, the
   * board out of play shows only what it showed when the reading began.
   */
  const isReviewShownRef = useRef(false);
  const [initialBoard, setInitialBoard] = useState<InitialBoardMessage | null>(null);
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
  const [matchError, setMatchError] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  // `undefined` until the server says which seat, if any, this viewer holds.
  const [viewerSlotIndex, setViewerSlotIndex] = useState<number | null | undefined>(undefined);
  // The seat the match record gives this account, while the connection has
  // not said yet: the rail keeps YOU on it from the first paint. A hotseat
  // account holds several, and only the server can say which one is up.
  const userId = session?.user.id ?? null;
  const recordSeat = useMemo(
    () => recordedSeat(match.participants, userId),
    [match.participants, userId],
  );
  const seatSlot = viewerSlotIndex === undefined ? recordSeat : viewerSlotIndex;
  // How each fallen army left, as the observations this page was handed say.
  const [falls, setFalls] = useState<ReadonlyMap<number, ArmyFall>>(() => new Map());
  const [spectatorFogActive, setSpectatorFogActive] = useState<boolean | null>(null);
  /**
   * How the match ended, once it has. Held rather than acted on: the result is
   * read over the board that produced it, and the page becomes a replay only
   * when the player says they are done looking at it.
   */
  const [matchResults, setMatchResults] = useState<MatchResults | null>(null);
  const [isResultOpen, setIsResultOpen] = useState(false);
  const [activePlayerSlot, setActivePlayerSlot] = useState<number | null>(null);
  /** Who the viewer is, and who each seat is, read when an action lands. */
  const actionContextRef = useRef<{
    viewerSlot: number | null | undefined;
    nameOf: (slot: number) => string | null;
    /** Who a line is said to: a seat, or somebody watching, and the names it knows. */
    viewer: Viewer;
  }>({ viewerSlot: undefined, nameOf: () => null, viewer: SEAT });
  const sayAction = useSeenActionAnnouncer();
  /**
   * The live board as this seat was last shown it, which an action landing
   * on it is measured against: what an attack took off each side.
   */
  const livePostRef = useRef<Observation | null>(null);
  /**
   * The board a reading last stood on, and where: a step on to the next
   * moment is measured against it, as a live action is against the live board.
   */
  const reviewPostRef = useRef<{ index: number; post: Observation } | null>(null);
  /** Note what an action was, and say it if it just landed. */
  // `actorSlot` is the seat that acted, for an action that just landed: the
  // seat holding the turn once it has, read from the message that brought it.
  // An action that ends a turn says nothing here, so the turn after it does
  // not lend it the wrong army's name.
  const seeAction = useCallback(
    (
      transition: SeenAction,
      index: number | null,
      isCounted: boolean,
      actorSlot: number | null | undefined,
    ) => {
      // An action is measured against the board just before it, which names
      // what it took off: live, the live board; read back, the moment before,
      // where the reading stepped on from it.
      const isLive = actorSlot !== undefined;
      const reviewed = reviewPostRef.current;
      const pre = isLive
        ? livePostRef.current
        : index !== null && reviewed?.index === index - 1
          ? reviewed.post
          : null;
      const { viewer } = actionContextRef.current;
      const summary = seenActionSummary(transition, pre, viewer);
      if (isLive) {
        const { viewerSlot, nameOf } = actionContextRef.current;
        sayAction(
          summary,
          actorSlot === null || actorSlot === viewerSlot ? null : nameOf(actorSlot),
          seenActionOutcome(transition, pre, viewer),
          // A review holds the board's moments back, power and all.
          !isReviewingRef.current,
        );
        livePostRef.current = transition.post;
      }
      if (summary === null || index === null) return;
      if (!isCounted) uncountedRef.current.push(index);
      // A line measured against the board before it can name what the
      // action took off the board; one read back without that board cannot.
      const line: SeenLine = { summary, isMeasured: pre !== null };
      setSeenActions((known) => {
        // The line the page saw land says at least as much as the same
        // action read back.
        if (!isLive && known.get(index)?.isMeasured) return known;
        const next = new Map(known);
        next.set(index, line);
        return next;
      });
    },
    [sayAction],
  );
  /** An action landed: the match stands one boundary further on. */
  const seeLiveAction = useCallback(
    (transition: SeenAction, activeSlot: number | null) => {
      const tip = liveTipRef.current === null ? null : liveTipRef.current + 1;
      liveTipRef.current = tip;
      seeAction(transition, tip, false, activeSlot);
    },
    [seeAction],
  );
  /** A count that may have gone wrong: forget what it placed, until an outline says. */
  const forgetUncounted = useCallback(() => {
    const uncounted = uncountedRef.current;
    uncountedRef.current = [];
    liveTipRef.current = null;
    if (uncounted.length === 0) return;
    setSeenActions((known) => {
      const next = new Map(known);
      for (const index of uncounted) next.delete(index);
      return next;
    });
  }, []);
  // Null until the server sends the first clock message.
  const [clock, setClock] = useState<MatchClockMessage | null>(null);
  // The nav badge counts the matches waiting on this player, and the server
  // publishes the seat on the move a moment after the action that moved it.
  // The tab that made the move does not wait for the poll to read it back.
  const [isEndingTurn, setIsEndingTurn] = useState(false);
  const [isResigning, setIsResigning] = useState(false);
  const [activatingPower, setActivatingPower] = useState<ActivatablePowerLevel>();
  const isEndingTurnRef = useRef(false);
  const isResigningRef = useRef(false);
  const isActivatingPowerRef = useRef(false);
  const finishEndingTurn = useCallback(() => {
    isEndingTurnRef.current = false;
    setIsEndingTurn(false);
  }, []);
  const finishResigning = useCallback(() => {
    isResigningRef.current = false;
    setIsResigning(false);
  }, []);
  const finishActivatingPower = useCallback(() => {
    isActivatingPowerRef.current = false;
    setActivatingPower(undefined);
  }, []);
  // A command the server refuses, or one that never leaves, puts the board back
  // the way it was: the unit selected at its origin with its route intact, so a
  // retry is one press rather than the whole move again.
  const restoreAfterRefusal = useCallback(() => {
    void runner.rejectPendingCommand().catch((error) => {
      console.error("Error restoring the board after a refused command:", error);
    });
  }, [runner]);
  /**
   * Every question about the match's past, paced by the host's answers, so a
   * key, the log and a drag never race: one is out, and only the newest
   * waits behind it.
   */
  const [seeks, isSeeking] = useLatestSeek<ReviewSeek>(({ index }) => {
    if (index === null) return returnToLiveMatch();
    beginReview();
    return requestReviewSeek(index);
  }, REVIEW_SEEKS);

  /**
   * End the reading and give the board back to play on, with the newest live
   * board the page holds put on it: the match as it stands, or, where the host
   * would not say, as the page was last shown it.
   */
  const putBoardBackInPlay = useCallback(() => {
    isReviewingRef.current = false;
    isReviewShownRef.current = false;
    returningToLiveRef.current = false;
    pendingStepRef.current = null;
    setReturnDay(livePostRef.current?.turn.day ?? null);
    setIsReviewing(false);
    setReviewPosition(null);
    handBoardBack(runner, boardKey, () => livePostRef.current).catch((error: unknown) => {
      console.error("Error returning to the live match:", error);
      setReviewError(REVIEW_RESTORE_FAILED);
    });
  }, [boardKey, runner]);

  const handleMatchMessage = useCallback(
    (message: MatchWebSocketMessage) => {
      if (movesOutline(message)) setOutlineRevision((revision) => revision + 1);
      const activeSlot = liveActiveSlot(message);
      if (activeSlot !== undefined) setActivePlayerSlot(activeSlot);
      switch (message.type) {
        case "initialBoard": {
          setBoardError(null);
          forgetUncounted();
          setInitialBoard(message);
          const opening = message.gameState?.observation;
          livePostRef.current = opening ?? null;
          if (opening) setFalls((known) => recordFalls(known, opening, true));
          return;
        }
        case "connected": {
          // A fresh connection supersedes whatever went wrong on the last one,
          // and opens on the live board.
          setMatchError(null);
          setReviewError(null);
          // A hotseat handoff to another seat of the same viewer closes the
          // turn with this frame and not with a player update, so the end turn
          // command must stop here too.
          finishEndingTurn();
          finishResigning();
          finishActivatingPower();
          setViewerSlotIndex(message.slotIndex);
          // A question out on the last connection is not coming back, and
          // another seat's log is not this one's: what the last seat saw or
          // was told says "your" of that seat's army. Nor is the board it last
          // read back, which a step of this seat's reading is never measured
          // against.
          toldAskedRef.current = new Set();
          if (message.slotIndex !== actionContextRef.current.viewerSlot) {
            setToldActions(new Map());
            setSeenActions(new Map());
            reviewPostRef.current = null;
          }
          // The notice arrives before this frame and only ever for a spectator,
          // so holding a seat here means an earlier notice has gone stale.
          if (message.slotIndex !== null) {
            setSpectatorFogActive(null);
          }
          return;
        }
        case "error": {
          // An order refused. A question about the past is never answered
          // with an error, so what the page has asked about it stands.
          finishEndingTurn();
          finishResigning();
          finishActivatingPower();
          setMatchError(message.message);
          restoreAfterRefusal();
          return;
        }
        case "reviewFailed": {
          // A question about the past that was not answered leaves every
          // order as it stands.
          if (message.request === "reviewOutline") {
            // The outline the page asks for on its own is a convenience; a
            // match that cannot be read back says so only when somebody
            // reaches back, with a step held for the outline. Seeks already
            // out are still answered.
            outlineAskedRef.current = null;
            if (!isReviewingRef.current || pendingStepRef.current === null) return;
            pendingStepRef.current = null;
          } else {
            // The answer to the oldest seek out; the others are still
            // answered.
            seeks.fail();
          }
          const wasReturning = returningToLiveRef.current;
          const isAnswerComing = seeks.flying !== null;
          // The way back, still out behind a refused outline, is read by its
          // own answer: the mark goes only once no seek is out.
          if (!isAnswerComing) returningToLiveRef.current = false;
          // The keys come back rather than staying pressed.
          if (!isAnswerComing) setIsReviewBusy(false);
          // A reading that could not leave, or never showed a moment, would
          // hold the board out of play with nothing on its way to it. The
          // seat can always play: the board goes back to the match as the
          // page was last shown it.
          if (!isAnswerComing && (wasReturning || !isReviewShownRef.current)) {
            putBoardBackInPlay();
          }
          setReviewError(
            message.message === REVIEW_REFUSED
              ? "This match cannot be read back."
              : "That moment of the match could not be shown.",
          );
          return;
        }
        case "spectatorNotice": {
          setSpectatorFogActive(message.fogActive);
          return;
        }
        case "matchOver": {
          // Nothing is invalidated here. Re-reading the match would flip its
          // phase and swap this page for the replay under the player, which is
          // the jump the result is meant to replace.
          finishEndingTurn();
          finishResigning();
          finishActivatingPower();
          setMatchResults(message.results);
          setIsResultOpen(true);
          return;
        }
        case "clock": {
          setClock(message);
          return;
        }
        case "playerUpdate": {
          seeLiveAction(message.transition, message.activePlayerSlot);
          setFalls((known) => recordFalls(known, message.transition.post, false));
          finishEndingTurn();
          void runner.applyLiveTransition(boardKey, message.transition).catch((error) => {
            console.error("Error applying live player transition:", error);
          });
          return;
        }
        case "reviewOutline": {
          // Actions counted on from the last outline stand where this one
          // says only if the count agrees with it.
          const tip = message.boundaries.length - 1;
          if (liveTipRef.current !== null && liveTipRef.current !== tip) forgetUncounted();
          uncountedRef.current = [];
          liveTipRef.current = tip;
          setReviewOutline(message.boundaries);
          setOutlineAnswered(outlineAskedRef.current);
          return;
        }
        case "reviewSummaries": {
          // Lines said to another seat, or to a seat when this page watches,
          // are not this page's.
          if (message.slotIndex !== actionContextRef.current.viewerSlot) return;
          // A run the host could not say is answered all the same: its lines
          // go on saying who acted, and are not asked about again.
          setToldAnswers((count) => count + 1);
          if (message.lines.length === 0) return;
          // The host names no player: the page names the owners it left.
          const { viewer } = actionContextRef.current;
          const nameOf = viewer.nameOf ?? (() => null);
          setToldActions((known) => {
            const next = new Map(known);
            for (const line of message.lines) {
              next.set(
                line.index,
                line.summary && nameSummaryOwner(line.summary, nameOf, viewer.type),
              );
            }
            return next;
          });
          return;
        }
        case "reviewState": {
          setIsReviewBusy(false);
          if (!isReviewingRef.current) {
            // An answer to a reading the page has already ended is never put
            // on a board that is live again.
            seeks.settle();
            return;
          }
          // A dragged scrubber passes over moments rather than watching them,
          // so even the one action after the last is shown as a position.
          const isScrubbed = seeks.flying?.target.isScrub ?? false;
          const observation = reviewedObservation(message);
          if (observation === null) {
            // A fogged match has no public board, so somebody holding no seat
            // in it has no earlier board to be shown either.
            returningToLiveRef.current = false;
            seeks.reset();
            setReviewError("A fogged match can only be read back by the seats playing it.");
            return;
          }

          if (returningToLiveRef.current) {
            // The match as it stands goes on the board. Anything the match
            // does after this answer arrives the ordinary way.
            livePostRef.current = observation;
            putBoardBackInPlay();
            // A step pressed during the trip back waits behind it, and goes
            // out now: it takes the board out of play again before the live
            // board reaches it. That board is then held at the edge and
            // dropped, and the next way back puts on a newer one.
            seeks.settle();
            return;
          }

          isReviewShownRef.current = true;
          setReviewPosition({ index: message.index, total: message.latestIndex });
          if (!isScrubbed && message.transition) {
            seeAction(message.transition, message.index, true, undefined);
          }
          reviewPostRef.current = { index: message.index, post: observation };
          void runner
            .applyReviewState(
              boardKey,
              (isScrubbed ? null : message.transition) ?? {
                post: observation,
                events: [],
              },
            )
            .catch((error) => {
              console.error("Error showing a reviewed position:", error);
              setReviewError("That moment of the match could not be shown.");
            });
          seeks.settle();
          return;
        }
        case "spectatorState": {
          if (!message.transition) return;
          const post = message.transition.post;
          seeLiveAction(message.transition, message.gameState.activePlayerSlot);
          setFalls((known) => recordFalls(known, post, false));
          void runner.applyLiveTransition(boardKey, message.transition).catch((error) => {
            console.error("Error applying live spectator transition:", error);
          });
          return;
        }
        default: {
          return;
        }
      }
    },
    [
      boardKey,
      finishActivatingPower,
      finishEndingTurn,
      finishResigning,
      forgetUncounted,
      putBoardBackInPlay,
      restoreAfterRefusal,
      runner,
      seeAction,
      seeLiveAction,
      seeks,
    ],
  );
  // The server lets only a signed-in viewer onto the match, so a signed-out
  // one is asked to sign in rather than shown a connection that cannot open.
  const isSignedOut = session === null;
  const { isSuperseded, reconnect, sendMessage, status } = useMatchWebSocket(
    matchId,
    handleMatchMessage,
    !isSignedOut,
    joinSlug,
  );
  // Until a connection has opened, waiting on one is not a problem: the first
  // connection reads in Text on ink 2, and warn means a connection that
  // dropped. A first connection that fails was refused, not dropped.
  const [hasConnected, setHasConnected] = useState(false);
  const [isRefused, setIsRefused] = useState(false);
  useEffect(() => {
    if (status === "connected") {
      setHasConnected(true);
      setIsRefused(false);
    } else if (status === "disconnected" || status === "error") {
      setIsRefused(true);
    }
  }, [status]);
  // A session that ended elsewhere still reads as signed in here, and the
  // server refuses it: ask again, so the page can say to sign in.
  useEffect(() => {
    if (isRefused && !hasConnected) {
      void queryClient.invalidateQueries({ queryKey: sessionQueryOptions().queryKey });
    }
  }, [hasConnected, isRefused, queryClient]);
  const connection: MatchConnection = isSignedOut
    ? "signedOut"
    : status === "connected"
      ? "connected"
      : hasConnected
        ? "reconnecting"
        : isRefused
          ? "refused"
          : "connecting";

  useEffect(() => {
    runner.setLiveCommandHandler((command) => {
      setMatchError(null);
      if (!sendMessage(command)) {
        setMatchError("The order could not be sent because the match connection is not open.");
        restoreAfterRefusal();
      }
    });
    return () => runner.setLiveCommandHandler(undefined);
  }, [restoreAfterRefusal, runner, sendMessage]);
  // The army the build menu speaks for. Its treasury pays for the order, and
  // its sprites are the ones the menu shows, in whatever depiction the viewer
  // has chosen for it.
  const viewerArmy = armies.find((army) => army.entry.playerId === seatSlot);
  // One account in more than one seat, as in hotseat: "your" tells none of
  // them apart, and each is named by its army in what is read back.
  const isHotseat = holdsSeveralSeats(viewerArmy?.userId ?? null, armies);

  useEffect(() => {
    if (activatingPower !== undefined && viewerArmy?.entry.activePower !== undefined) {
      finishActivatingPower();
    }
  }, [activatingPower, finishActivatingPower, viewerArmy?.entry.activePower]);

  // A seat resigns while any seat holds the turn, so the updates that follow
  // the order speak for other players as often as for this one. The order is
  // done when the board says this army has left, and not before.
  useEffect(() => {
    if (isResigning && viewerArmy?.entry.eliminated === true) {
      finishResigning();
    }
  }, [finishResigning, isResigning, viewerArmy?.entry.eliminated]);

  useEffect(() => {
    if (status !== "connected") {
      finishEndingTurn();
      finishResigning();
      finishActivatingPower();
    }
  }, [finishActivatingPower, finishEndingTurn, finishResigning, status]);

  const handleActivatePower = useCallback(
    (level: ActivatablePowerLevel) => {
      if (
        isActivatingPowerRef.current ||
        status !== "connected" ||
        viewerSlotIndex === null ||
        viewerSlotIndex === undefined ||
        viewerSlotIndex !== activePlayerSlot
      ) {
        return;
      }

      isActivatingPowerRef.current = true;
      setActivatingPower(level);
      setMatchError(null);
      if (!sendMessage({ type: "activatePower", level })) {
        finishActivatingPower();
        setMatchError("The CO power could not be activated because the connection is not open.");
        return;
      }
      setProductionOptions(null);
    },
    [
      activePlayerSlot,
      finishActivatingPower,
      sendMessage,
      setProductionOptions,
      status,
      viewerSlotIndex,
    ],
  );

  /**
   * Give the match up, from wherever the player is standing in it.
   *
   * The one order a seat may send while another seat holds the turn, so it
   * asks nothing of the clock and nothing of the board: whoever is playing
   * keeps playing, and this army leaves. The menu has already asked the
   * question, so this sends the order.
   */
  const handleResign = useCallback(() => {
    if (
      isResigningRef.current ||
      status !== "connected" ||
      viewerSlotIndex === null ||
      viewerSlotIndex === undefined
    ) {
      return;
    }

    isResigningRef.current = true;
    setIsResigning(true);
    setMatchError(null);
    if (!sendMessage({ type: "resign" })) {
      finishResigning();
      setMatchError("The match could not be resigned because the connection is not open.");
      return;
    }
    setProductionOptions(null);
  }, [finishResigning, sendMessage, setProductionOptions, status, viewerSlotIndex]);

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
    if (
      isEndingTurnRef.current ||
      turnReadiness === undefined ||
      status !== "connected" ||
      viewerSlotIndex === null ||
      viewerSlotIndex === undefined ||
      viewerSlotIndex !== activePlayerSlot
    ) {
      return;
    }

    isEndingTurnRef.current = true;
    setIsEndingTurn(true);
    setMatchError(null);
    if (!sendMessage({ type: "endTurn" })) {
      finishEndingTurn();
      setMatchError("The command could not be sent because the match connection is not open.");
      return;
    }
    setProductionOptions(null);
    offerAlerts();
  }, [
    activePlayerSlot,
    finishEndingTurn,
    offerAlerts,
    sendMessage,
    setProductionOptions,
    status,
    turnReadiness,
    viewerSlotIndex,
  ]);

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

  const requestEndTurnRef = useRef(requestEndTurn);
  requestEndTurnRef.current = requestEndTurn;
  useEffect(() => {
    runner.setEndTurnRequestHandler(() => requestEndTurnRef.current("chord"));
    return () => runner.setEndTurnRequestHandler(undefined);
  }, [runner]);

  const handleBuildUnit = useCallback(
    (unit: UnitKind, x: number, y: number) => {
      setMatchError(null);
      if (
        !sendMessage({
          type: "build",
          position: { x, y },
          unit_type: unit,
        })
      ) {
        setMatchError("The unit could not be built because the match connection is not open.");
        return;
      }
      // The server remains authoritative. Close the advisory menu immediately;
      // a rejection arrives through the normal websocket error message.
      setProductionOptions(null);
    },
    [sendMessage, setProductionOptions],
  );

  const handleDisplayFactionChange = useCallback(
    (playerId: number, factionId: number | null) => {
      void runner.setPlayerDisplayFaction(playerId, factionId).catch((error) => {
        console.error("Error updating match faction depiction:", error);
      });
    },
    [runner],
  );

  /**
   * Where the viewer is standing, counted in actions taken.
   *
   * Null until the match has said how long it is, which it is only asked once
   * somebody reaches for an earlier moment.
   */
  const currentReviewIndex =
    reviewPosition?.index ?? (reviewOutline === null ? null : reviewOutline.length - 1);

  /**
   * Take the board out of play.
   *
   * Orders are spelled against the units on the board, and the units on a
   * board being read moved long ago. So the menus close, the engine stops
   * taking orders, and the live match waits at the edge until the viewer comes
   * back to it.
   */
  const beginReview = useCallback(() => {
    if (isReviewingRef.current) return;
    isReviewingRef.current = true;
    isReviewShownRef.current = false;
    setIsReviewing(true);
    setProductionOptions(null);
    setUnitActions(null);
    void runner.enterBoardReview(boardKey).catch((error) => {
      console.error("Error taking the board out of play:", error);
    });
  }, [boardKey, runner, setProductionOptions, setUnitActions]);

  /** Ask for one boundary, and report whether the question got out. */
  const requestReviewSeek = useCallback(
    (index: number | null) => {
      setReviewError(null);
      if (!sendMessage({ type: "reviewSeek", index })) {
        setReviewError(REVIEW_UNREACHABLE);
        return false;
      }
      setIsReviewBusy(true);
      return true;
    },
    [sendMessage],
  );

  /**
   * Step by actions or by turns.
   *
   * A step needs to know where it is starting from, and a viewer who has asked
   * the match nothing yet does not know how long it is. The step is held until
   * the outline answers that, so the first press does what every later one
   * does rather than nothing.
   */
  const isOutlineFresh = reviewOutline !== null && outlineAnswered === outlineRevision;
  const requestStep = useCallback(
    (kind: "action" | "turn", delta: number) => {
      beginReview();
      const boundaries = reviewOutline;
      if (boundaries === null || currentReviewIndex === null || !isOutlineFresh) {
        // A step held for an outline that was never asked for would wait for
        // an answer nothing is coming back with, under a key that stays busy.
        if (outlineAskedRef.current !== outlineRevision) {
          if (!sendMessage({ type: "reviewOutline" })) {
            setReviewError(REVIEW_UNREACHABLE);
            return;
          }
          outlineAskedRef.current = outlineRevision;
        }
        pendingStepRef.current = { kind, delta };
        setIsReviewBusy(true);
        return;
      }

      // A step pressed before the last one was answered counts from where
      // that one is going, so quick presses are each a step.
      const going = seeks.newest?.target;
      const from =
        going !== undefined && going.index !== null && !going.isScrub
          ? going.index
          : currentReviewIndex;
      const target = stepTarget(boundaries, from, kind, delta);
      if (target === null) {
        // Nothing further that way: a step still going keeps its busy key.
        if (seeks.flying === null) setIsReviewBusy(false);
        return;
      }
      seeks.request({ index: target, isScrub: false });
    },
    [
      beginReview,
      currentReviewIndex,
      isOutlineFresh,
      outlineRevision,
      reviewOutline,
      seeks,
      sendMessage,
    ],
  );

  // The outline, asked for once the host has said who is watching, and again
  // whenever the match moves on. A watcher of a fogged match is shown no
  // earlier board, so they are not given its outline either.
  useEffect(() => {
    if (status !== "connected" || viewerSlotIndex === undefined || spectatorFogActive === true) {
      return;
    }
    if (outlineAskedRef.current === outlineRevision) return;
    if (sendMessage({ type: "reviewOutline" })) outlineAskedRef.current = outlineRevision;
  }, [outlineRevision, sendMessage, spectatorFogActive, status, viewerSlotIndex]);

  // The day the log shows, said in full: a line the page was not open to see
  // is asked of the host, which says it as this seat was shown it. A seat
  // that loads the page after its opponent's turn reads that turn here, and
  // so does somebody watching an open match; a fogged one tells them nothing.
  useEffect(() => {
    if (status !== "connected" || viewerSlotIndex === undefined) return;
    if (viewerSlotIndex === null && spectatorFogActive === true) return;
    if (turnLog === null || currentReviewIndex === null) return;
    const shownDay = actionDay(turnLog, currentReviewIndex);
    if (shownDay === null) return;
    const asked = toldAskedRef.current;
    const unsaid = dayLines(turnLog, shownDay)
      .filter((line) => line.summary === null && !asked.has(line.index))
      .map((line) => line.index);
    if (unsaid.length === 0) return;
    // A day longer than one question takes is asked in turn, as each answer
    // comes back.
    const first = Math.min(...unsaid);
    const last = Math.min(Math.max(...unsaid), first + MAX_SUMMARY_SPAN - 1);
    if (!sendMessage({ type: "reviewSummaries", first, last })) return;
    for (let index = first; index <= last; index += 1) asked.add(index);
  }, [
    currentReviewIndex,
    sendMessage,
    spectatorFogActive,
    status,
    toldAnswers,
    turnLog,
    viewerSlotIndex,
  ]);

  // A step that was waiting on the outline, taken now that it has one.
  useEffect(() => {
    const pending = pendingStepRef.current;
    if (pending === null || reviewOutline === null || !isOutlineFresh) return;
    pendingStepRef.current = null;

    const target = stepTarget(
      reviewOutline,
      reviewPosition?.index ?? reviewOutline.length - 1,
      pending.kind,
      pending.delta,
    );
    if (target === null) {
      setIsReviewBusy(false);
      return;
    }
    seeks.request({ index: target, isScrub: false });
  }, [isOutlineFresh, reviewOutline, reviewPosition, seeks]);

  /** Come back to the match as it stands. */
  const returnToLiveMatch = useCallback(() => {
    if (!isReviewingRef.current) return false;
    // The end of a match still being played moves, so it is named rather than
    // counted to: an index that was the end a moment ago may be behind by the
    // time the question arrives. The board is only marked as coming back once
    // the question is away: a mark left standing over a question that never
    // left would read the next answer as this one's.
    returningToLiveRef.current = requestReviewSeek(null);
    return returningToLiveRef.current;
  }, [requestReviewSeek]);

  // A connection that dropped took the reading with it: what the viewer was
  // shown came from the host, and the board is rebuilt from the snapshot the
  // next connection opens with.
  useEffect(() => {
    if (status === "connected") return;
    isReviewingRef.current = false;
    returningToLiveRef.current = false;
    pendingStepRef.current = null;
    seeks.reset();
    setIsReviewing(false);
    setIsReviewBusy(false);
    setReviewPosition(null);
    setReviewOutline(null);
    // The outline is not asked for again here: the next connection opens
    // with its board, which asks for it.
    setOutlineAnswered(null);
    // The engine is told as well as the page. A board left under review holds
    // the live match at the edge, so the next connection's own board would
    // wait there rather than being played on.
    void runner.exitBoardReview(boardKey).catch((error: unknown) => {
      console.error("Error giving the board back after a dropped connection:", error);
    });
  }, [boardKey, runner, seeks, status]);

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
  const views = useMemo<ArmyView[]>(
    () =>
      armies.map((army) => ({
        // One account in several seats would title every card with one
        // name: each is titled with its army, as the turn and the log say.
        army: withCallName(army, armies),
        isViewer: seatSlot === army.entry.playerId,
        clock: readArmyClock(clock, army.entry.playerId, now, clockInitialMs),
        fall: army.entry.eliminated
          ? readFall(falls.get(army.entry.playerId), reviewOutline, army.entry.playerId, turnOrder)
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
      falls,
      handleDisplayFactionChange,
      isReviewing,
      isSignedOut,
      now,
      reviewOutline,
      seatSlot,
      spectatorFogActive,
      status,
      turnOrder,
    ],
  );

  // Before the first answer to a reading, the scrubber stands on the outline,
  // so a drag that began the reading is not cut short under the pointer.
  const reviewShown =
    isReviewing && reviewPosition !== null
      ? reviewPosition
      : reviewOutline === null
        ? null
        : { index: reviewOutline.length - 1, total: reviewOutline.length - 1 };
  // A fogged match has no board a watcher may read, so it offers them no
  // controls for reading one either; nor does a match a signed-out viewer
  // cannot open.
  const review: ReviewModel | null =
    spectatorFogActive === true || isSignedOut
      ? null
      : {
          position: reviewShown,
          isAtLatest: !isReviewing,
          canStepBack: isReviewing
            ? (reviewPosition?.index ?? 1) > 0
            : // A match nobody has played yet has nothing behind it.
              reviewOutline === null || reviewOutline.length > 1,
          canStepForward:
            isReviewing && (reviewPosition === null || reviewPosition.index < reviewPosition.total),
          canStepTurnBack:
            reviewOutline === null || currentReviewIndex === null
              ? !isReviewing
              : previousTurnStart(reviewOutline, currentReviewIndex) !== null,
          canStepTurnForward:
            isReviewing &&
            (reviewOutline === null ||
              currentReviewIndex === null ||
              nextTurnStart(reviewOutline, currentReviewIndex) !== null),
          latestLabel: "Live",
          // A step goes from the board as it stands, so it waits for every
          // question a drag still has out.
          isBusy: isReviewBusy || isSeeking || status !== "connected",
          onSeekStart: () => seeks.request({ index: 0, isScrub: false }),
          onStep: (delta: number) => requestStep("action", delta),
          onTurnStep: (delta: number) => requestStep("turn", delta),
          onSeekLatest: () => seeks.request({ index: null, isScrub: false }),
          onSeek:
            reviewOutline === null
              ? undefined
              : (index: number) => {
                  if (index >= reviewOutline.length - 1 && !isReviewingRef.current) return;
                  // A step still waiting on the outline is older than the drag.
                  pendingStepRef.current = null;
                  seeks.request({ index, isScrub: true });
                },
          isSeeking,
          onSeekRelease: (index: number) => {
            // Let go at the end is back to the match as it stands. That end
            // moves, so it is named rather than counted to.
            if (reviewShown !== null && index >= reviewShown.total) {
              seeks.request({ index: null, isScrub: true });
            }
          },
          dayStarts: reviewOutline === null ? undefined : dayStarts(reviewOutline),
          hasLastKey: false,
        };

  useEffect(() => {
    const nameOf = (slot: number) => callNameOf(armies, slot);
    // Somebody watching is told whose every unit in a fight is; a seat, whose
    // another's unit of the same kind as its own is, to tell the two apart.
    // Both by the name the army is called by, as the line's own prefix names
    // it: its player's, or in hotseat its own.
    actionContextRef.current = {
      viewerSlot: viewerSlotIndex,
      nameOf,
      viewer: {
        type: viewerSlotIndex === null ? "watcher" : "seat",
        nameOf: (owner) => nameOf(Number(owner)),
      },
    };
  });
  // A reading of the past says each step as the replay does. Out of a
  // reading it follows the match quietly, so the first step back is a step.
  const momentIndex = isReviewing ? currentReviewIndex : (turnLog?.length ?? 0) - 1;
  useMomentAnnouncer(
    turnLog === null || momentIndex === null || momentIndex < 0
      ? null
      : {
          index: momentIndex,
          total: turnLog.length - 1,
          day: turnLog[momentIndex]?.day ?? 1,
          activePlayerId: reviewOutline?.[momentIndex]?.activeSlot ?? null,
        },
    turnLog,
    (playerId) => callNameOf(armies, playerId),
    !isReviewing,
    // Seats held alike are each named, the seat up now too.
    isHotseat ? null : (viewerSlotIndex ?? null),
  );
  return (
    <>
      <ActiveMatchScreen
        activatingPower={activatingPower}
        boardKey={boardKey}
        activePlayerSlot={activePlayerSlot}
        armies={armies}
        alertsOffer={alertsOffer}
        boardError={boardError}
        connection={connection}
        day={day}
        initialBoard={initialBoard}
        isDayNew={landingDay !== null && landingDay === day && !isReviewing}
        isEndingTurn={isEndingTurn}
        isPlayer={isPlayer}
        isResigning={isResigning}
        isReviewing={isReviewing}
        isSuperseded={isSuperseded}
        isTurnReadinessKnown={turnReadiness !== undefined}
        isTurnSpent={turnResidue === null}
        isViewerOut={isViewerOut}
        log={
          review === null || reviewOutline === null || currentReviewIndex === null
            ? null
            : {
                boundaries: turnLog ?? [],
                currentIndex: currentReviewIndex,
                // A row is read the way a step is, so the next action plays
                // out rather than being jumped to as the scrubber does.
                onSeek: (index: number) => {
                  if (index >= reviewOutline.length - 1 && !isReviewing) return;
                  seeks.request({ index, isScrub: false });
                },
              }
        }
        match={match}
        matchError={matchError}
        onActivatePower={handleActivatePower}
        onBoardError={setBoardError}
        onBuildUnit={handleBuildUnit}
        onEndTurn={() => requestEndTurn("button")}
        onResign={handleResign}
        onDismissMatchError={() => setMatchError(null)}
        onReturnToLive={() => {
          setReviewError(null);
          if (isReviewingRef.current) seeks.request({ index: null, isScrub: false });
        }}
        players={livePlayers}
        reconnect={reconnect}
        returnDay={returnDay}
        review={review}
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
        isEnding={isEndingTurn}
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
          onOpenChange={setIsResultOpen}
          onWatchReplay={() => {
            setIsResultOpen(false);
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
function readFall(
  seen: ArmyFall | undefined,
  outline: readonly ReviewBoundary[] | null,
  playerId: number,
  turnOrder: readonly number[],
): ArmyFall {
  const day = seen?.day ?? (outline ? fallDayFromOutline(outline, playerId, turnOrder) : null);
  return { day, reason: seen?.reason ?? null };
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
  isSuperseded,
  isTurnReadinessKnown,
  isTurnSpent,
  isViewerOut,
  log,
  match,
  matchError,
  onActivatePower,
  onBoardError,
  onBuildUnit,
  onEndTurn,
  onResign,
  onDismissMatchError,
  onReturnToLive,
  players,
  reconnect,
  returnDay,
  review,
  reviewError,
  runner,
  spectatorFogActive,
  status,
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
  /** The server closed this tab's connection because others are open. */
  isSuperseded: boolean;
  isTurnReadinessKnown: boolean;
  isTurnSpent: boolean;
  isViewerOut: boolean;
  /** The match's outline and where the viewer stands in it, once the host has said. */
  log: {
    boundaries: readonly LogBoundary[];
    currentIndex: number;
    onSeek: (index: number) => void;
  } | null;
  match: MatchSnapshot;
  matchError: string | null;
  onActivatePower: (level: ActivatablePowerLevel) => void;
  onBoardError: (message: string | null) => void;
  onBuildUnit: (unit: UnitKind, x: number, y: number) => void;
  onEndTurn: () => void;
  onResign: () => void;
  /** Leave a reading of the past that failed, back to the match as it stands. */
  onReturnToLive: () => void;
  /** Clear a refused order's notice once the board is back where it was. */
  onDismissMatchError: () => void;
  players: LiveMatchPlayer[];
  reconnect: () => void;
  /** The live day a reading went back to, which the board may not show yet. */
  returnDay: number | null;
  review: ReviewModel | null;
  reviewError: string | null;
  runner: GameRunner;
  spectatorFogActive: boolean | null;
  status: MatchWebSocketStatus;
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
  const onBoardErrorRef = useRef(onBoardError);
  onBoardErrorRef.current = onBoardError;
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
  const hoveredTile = useGameStore((state) => state.hoveredTile);
  const productionSite = productionOptions?.site;
  const mapDims = initialBoard
    ? { width: initialBoard.map.width, height: initialBoard.map.height }
    : null;
  const layout = useTableLayout(tableRef, mapDims, isPhone);
  // A board opens at the table's scale on the player's army the first time
  // it loads. A reconnect sends the same board again, which keeps the view
  // the player had, zoom and all. A turn or a return from review loads none.
  const [openings, setOpenings] = useState(0);
  const openView = useOpeningView(runner, layout, openings);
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
  // Each Try again loads the board afresh.
  const [loadAttempt, setLoadAttempt] = useState(0);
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
          await runner.loadLiveMatch(
            boardKey,
            initialBoard.map,
            playersRef.current,
            initialBoard.gameState.observation,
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
        if (!canceled && !isAgain) setOpenings((count) => count + 1);
      })
      .catch((error: unknown) => {
        console.error("Error loading match map:", error);
        if (canceled) return;
        onBoardErrorRef.current(
          error instanceof Error ? error.message : "The engine did not report a reason.",
        );
      });

    return () => {
      canceled = true;
    };
  }, [boardKey, initialBoard, isFogged, liveBoard, loadAttempt, runner]);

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
    seatArmyIds(match.participants),
  );
  const isViewerTurn = isPlayer && viewerSlotIndex === activePlayerSlot;
  // The viewer's turn ends with the board back as it opened, wherever the turn
  // left the view.
  const wasViewerTurnRef = useRef(isViewerTurn);
  useEffect(() => {
    if (wasViewerTurnRef.current && !isViewerTurn) openView();
    wasViewerTurnRef.current = isViewerTurn;
  }, [isViewerTurn, openView]);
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
  const reviewed = isReviewing && log !== null ? log : null;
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
  const hasOrders = unitActions !== null && unitActions.destination !== undefined;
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
            onBoardError(null);
            // A load that failed leaves no board to keep the view of, though
            // the engine may have taken the match before it failed.
            liveBoardRef.current = null;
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
      {isSuperseded ? (
        <MatchNotice
          action={tryAgainKey(reconnect)}
          description="It was closed here because it is open in too many other tabs."
          title="The match is open elsewhere"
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
    isSuperseded ||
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
      <ConnectionState status={connection} />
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
      {log && review?.onSeek ? (
        <TurnLog
          armies={armies}
          boundaries={log.boundaries}
          currentIndex={log.currentIndex}
          isDisabled={review.isBusy}
          onSeek={log.onSeek}
        />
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
          {labReadout && hoveredTile?.terrainName === "Lab" ? (
            <LabKey lab={labReadout} onOpen={() => setIsLabSheetOpen(true)} />
          ) : null}
          <ViewKey key="view" runner={runner} />
        </>
      )}
    </HStack>
  );

  const dock =
    isReviewing && review ? (
      <PhoneReviewBar review={review} />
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
              line={connection === "reconnecting" ? "reconnecting" : "connecting"}
              name={connection === "reconnecting" ? "Reconnecting" : "Connecting"}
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
        foot={review ? <ReviewFoot review={review} /> : undefined}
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
                {review && !isReviewing ? (
                  <InkIconKey
                    icon={IconReplay}
                    isDisabled={review.isBusy || !review.canStepBack}
                    label="Review earlier moments"
                    onPress={() => review.onStep(-1)}
                  />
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

      <ModalSheet
        isOpen={isTileSheetOpen}
        onOpenChange={setIsTileSheetOpen}
        title={hoveredTile?.unit?.name ?? hoveredTile?.terrainName ?? "Tile"}
      >
        <TileDetails />
      </ModalSheet>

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
