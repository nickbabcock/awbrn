import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  pressBoardKey,
  useCanvasCourierSurface,
  usePageBoardKeys,
} from "#/canvas_courier/index.ts";
import { EngineFailedNotice } from "#/components/FailureNotices.tsx";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import { TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useEngineFailure } from "#/engine/runtime_context.tsx";
import { useGameStore } from "#/engine/store.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import { ArmySheet, type ArmyView } from "#/matches/components/Armies.tsx";
import { BoardForecast, PhoneTargets } from "#/matches/components/AttackForecast.tsx";
import { aimedAttack, isHeldAim } from "#/matches/components/attack_forecast.ts";
import {
  useBoardMap,
  useHasBoardView,
  useOpeningView,
  useTableLayout,
  WholeMapKey,
} from "#/matches/components/BoardControls.tsx";
import { BoardTable, boardCanvasClass } from "#/matches/components/BoardTable.tsx";
import { BuildMenu } from "#/matches/components/BuildMenu.tsx";
import { EndTurnKey } from "#/matches/components/EndTurn.tsx";
import { ArmySide, DayHead, OtherArmies } from "#/matches/components/Flank.tsx";
import { pickFlanks } from "#/matches/components/flanks.ts";
import { IdleUnits } from "#/matches/components/IdleUnits.tsx";
import { KeysHelp, openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import {
  DockRow,
  FLANKS_MIN,
  FullscreenKey,
  InkIconKey,
  MatchFrame,
  MatchNotice,
  useFullscreenEnabled,
  useMatchMode,
  WaitCell,
} from "#/matches/components/MatchFrame.tsx";
import { GoKey, matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { MatchMoment } from "#/matches/components/MatchMoment.tsx";
import { PhoneBoardKeys } from "#/matches/components/PhoneBoardKeys.tsx";
import {
  ArmedPower,
  DockPowerKey,
  DockSlots,
  DockStopKey,
  PhoneDock,
} from "#/matches/components/PhoneDock.tsx";
import { layerOpen } from "#/matches/components/review_keys.ts";
import { Scoreline } from "#/matches/components/Scoreline.tsx";
import { UnitActionMenu } from "#/matches/components/UnitActionMenu.tsx";
import { menuClearance } from "#/matches/components/unload_orders.ts";
import { useArmedPower } from "#/matches/components/useArmedPower.ts";
import { useBoardCover, useTargetsCover } from "#/matches/components/useBoardCover.ts";
import { useLeaving } from "#/matches/components/useLeaving.ts";
import { whiteKey } from "#/matches/components/white_key.ts";
import { teamFromId } from "#/matches/teams.ts";
import { describeTurnResidue } from "#/matches/turn_residue.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import { SheetArmy } from "#/ui/army.ts";
import { Button } from "#/ui/Button.tsx";
import { IconFullScreen, IconKeyboard, IconMore } from "#/ui/icons.tsx";
import { MenuRow, ModalSheet } from "#/ui/ModalSheet.tsx";
import { css } from "#styled/css";

/** What a page asks of the engine, with the last refusal kept for its board to say. */
export function useAsk() {
  const [error, setError] = useState<string | null>(null);
  const ask = useCallback((request: Promise<unknown>, fallback: string) => {
    setError(null);
    void request.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : fallback),
    );
  }, []);
  return { ask, error, clear: () => setError(null) };
}

/**
 * A match with no server behind it, in the match's own frame: `onOrder` takes each order the board
 * asks for, and the page adds its own keys and words around it.
 */
export function LocalBoard({
  asks,
  back,
  boardCount,
  dockEnd,
  dockKeys = null,
  failure = null,
  far,
  goKey: pageKey,
  hasNext = true,
  isOver = false,
  keys,
  lost,
  menu,
  near,
  onOrder,
  overlay,
  runner,
  scoreline,
  seat,
  stands,
  title,
  words,
}: {
  asks: ReturnType<typeof useAsk>;
  back: ReactNode;
  /** Counts the boards opened: each opens its view afresh. */
  boardCount: number;
  /** A phone's keys after the three places of its dock. */
  dockEnd?: ReactNode;
  /** A phone's keys where the white one stands, while there is none. */
  dockKeys?: ReactNode;
  /** Why there is no board. */
  failure?: ReactNode;
  /** What stands under the far army on a desktop. */
  far?: ReactNode;
  /** The page's own white key. */
  goKey?: ReactNode;
  /** Offers the next unit or base, as a match does. */
  hasNext?: boolean;
  /** No more orders are taken. */
  isOver?: boolean;
  /** The page's keys, over the near side's on a desktop. */
  keys: ReactNode;
  /** What an engine that failed takes with it. */
  lost: string;
  /** The page's rows of a phone's menu. */
  menu?: (close: () => void) => ReactNode;
  /** What stands under the near army, in place of its units yet to act. */
  near?: ReactNode;
  /** An order it refuses has put the board's selection back. */
  onOrder: (command: PlayerCommand) => Promise<unknown>;
  /** Drawn over the board, taking no press from it. */
  overlay?: ReactNode;
  runner: GameRunner;
  /** A phone's line over the board, in place of the armies'. */
  scoreline?: ReactNode;
  /** The player's own army. Without one, each army is the player's in its turn. */
  seat?: number;
  /**
   * Who stands at the head of each side. A guest is not the near army's commander, whose details
   * would be a stranger's.
   */
  stands?: { near: ReactNode; far: ReactNode; isGuest: boolean };
  title: string;
  /** What each of them says, under their picture. */
  words?: { near: ReactNode; far: ReactNode };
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
    canvasClassName: boardCanvasClass,
  });
  usePageBoardKeys(() => runner.host.canvas, layerOpen);
  const roster = useGameStore((state) => state.playerRoster);
  const production = useGameStore((state) => state.productionOptions);
  const setProduction = useGameStore((state) => state.actions.setProductionOptions);
  const unitActions = useGameStore((state) => state.unitActions);
  const attackPreview = useGameStore((state) => state.attackPreview);
  const inspectedUnit = useGameStore((state) => state.inspectedUnit);
  const turnReadiness = useGameStore((state) => state.turnReadiness);
  const engineFailure = useEngineFailure(runner);
  const hasBoardView = useHasBoardView();
  const boardMap = useBoardMap();
  const mode = useMatchMode();
  const isPhone = mode === "phone" || mode === "side";
  const isFullscreenEnabled = useFullscreenEnabled();
  const isImmersiveNotice = useImmersiveNotice(fullscreenMode);
  const tableRef = useRef<HTMLDivElement>(null);
  const layout = useTableLayout(isPhone ? tableRef : surfaceRef, boardMap, {
    beside: isPhone ? 0 : FLANKS_MIN,
    fills: isPhone,
  });
  // Until the first opens, the board of the page before is still there.
  const isOpened = useOpeningView(runner, layout, boardCount) && boardCount > 0;
  const coverBoard = useBoardCover(runner);
  const { coverByTargets, targetsRise } = useTargetsCover(canvasContainerRef, coverBoard);
  const { ask, error } = asks;
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isTileSheetOpen, setIsTileSheetOpen] = useState(false);
  // The army stays in the sheet while it closes, so its exit can play.
  const [sheetArmyId, setSheetArmyId] = useState<number | null>(null);
  const [isArmySheetOpen, setIsArmySheetOpen] = useState(false);
  const openArmySheet = (playerId: number) => {
    setSheetArmyId(playerId);
    setIsArmySheetOpen(true);
  };
  const openNear = stands?.isGuest ? undefined : openArmySheet;

  // The board takes the keys once it is drawn.
  useEffect(() => {
    if (hasBoardView) focus();
  }, [focus, hasBoardView]);

  const order = useCallback(
    (command: PlayerCommand) => ask(onOrder(command), "The order could not be given."),
    [ask, onOrder],
  );
  // The board asks the host to carry each order, as in a match. Here the host
  // gives the order straight back to the engine, which plays it locally.
  useEffect(() => {
    runner.setLiveCommandHandler(order);
    runner.setEndTurnRequestHandler(() => order({ type: "endTurn" }));
    return () => {
      runner.setLiveCommandHandler(undefined);
      runner.setEndTurnRequestHandler(undefined);
    };
  }, [order, runner]);

  const views = useMemo<ArmyView[]>(
    () =>
      (roster?.players ?? []).map((entry) => {
        const isActive = !entry.eliminated && roster?.activePlayerId === entry.playerId;
        return {
          army: {
            entry,
            hasLiveStats: true,
            isActive,
            name: entry.displayFactionName,
            userId: null,
          },
          clock: null,
          isViewer: seat === undefined ? isActive : entry.playerId === seat,
        };
      }),
    [roster, seat],
  );
  const flanks = pickFlanks(views, roster?.activePlayerId ?? null);
  const mover = views.find((view) => view.army.isActive);
  const own = flanks.near?.army.entry ?? null;
  const active = flanks.near?.army.isActive ? own : null;
  const viewerTeam = teamFromId(own?.team);
  const factionCode = own?.displayFactionCode ?? "os";

  const activate = (level: ActivatablePowerLevel) => {
    order({ type: "activatePower", level });
    setProduction(null);
  };
  const power = useArmedPower({
    entry: active,
    focus,
    onActivate: active ? activate : undefined,
    runner,
  });

  const aim = aimedAttack(attackPreview);
  const hasOrders = unitActions !== null && !isHeldAim(unitActions.options, aim);
  const site = production?.site;
  const isSelecting = inspectedUnit !== null;
  const nameTarget = (target: { x: number; y: number }, fires = false) => {
    ask(runner.nameTarget(target, fires), "The target could not be named.");
    focus();
  };
  const press = (code: "KeyE" | "Escape") => {
    const canvas = runner.host.canvas;
    if (canvas) pressBoardKey(canvas, code);
    focus();
  };
  const idle = turnReadiness?.idle ?? [];
  const white = whiteKey({
    isPowerChosen: power.armed !== null,
    isAiming: aim !== null,
    isOver,
    idleUnits: idle.length,
    freeSites: turnReadiness?.freeSites ?? 0,
  });
  const goKey =
    white === "usePower" ? (
      <GoKey hint="Enter" key="go" label="Use power" onPress={power.spend} ref={power.goKeyRef} />
    ) : white === "fire" && aim !== null ? (
      <GoKey
        hint="Enter"
        key="fire"
        label="Fire"
        onPress={() => nameTarget(aim.target, true)}
        ref={power.goKeyRef}
      />
    ) : hasNext && (white === "nextUnit" || white === "nextBase") ? (
      <GoKey
        hint="E"
        key="go"
        label={white === "nextUnit" ? "Next unit" : "Next base"}
        onPress={() => press("KeyE")}
        ref={power.goKeyRef}
      />
    ) : (
      (pageKey ?? null)
    );
  const endTurnKey = (size: "flank" | "dock") => (
    <EndTurnKey
      factionCode={factionCode}
      isDisabled={active === null}
      isLoading={false}
      isQuiet={aim !== null}
      isSpent={describeTurnResidue(turnReadiness, power.ready.length > 0) === null}
      onPress={() => order({ type: "endTurn" })}
      size={size}
    />
  );
  const nearSide = (
    <ArmySide
      foot={
        <>
          {isPhone ? null : keys}
          {mode === "side" ? null : goKey}
          {isOver ? null : endTurnKey("flank")}
        </>
      }
      gain={aim?.charge?.attacker}
      head={<DayHead back={back} day={roster?.day ?? null} />}
      isTimed={false}
      onOpen={openNear}
      power={power}
      side="near"
      stand={stands?.near}
      view={flanks.near}
      viewerTeam={viewerTeam}
      words={words?.near}
    >
      {near ??
        (power.armed === null ? (
          <IdleUnits
            factionCode={factionCode}
            idle={idle}
            onShow={(tile) => ask(runner.centerOn(tile), "The unit could not be shown.")}
          />
        ) : null)}
    </ArmySide>
  );
  const farSide = (
    <ArmySide
      foot={isPhone ? null : <WholeMapKey isWide runner={runner} />}
      gain={
        aim?.forecast.target.type === "unit" &&
        aim.forecast.target.factionCode === flanks.far?.army.entry.actualFactionCode
          ? aim.charge?.target
          : undefined
      }
      head={
        <div className={css(styles.keys)}>
          {isFullscreenEnabled ? (
            <FullscreenKey
              isFullscreen={isFullscreen}
              onEnter={enterFullscreen}
              onExit={exitFullscreen}
            />
          ) : null}
          <InkIconKey
            icon={isPhone ? IconMore : IconKeyboard}
            label={isPhone ? "Match menu" : "Keys"}
            onPress={isPhone ? () => setIsMenuOpen(true) : openKeysHelp}
            css={matchKeyStyles.bare}
          />
        </div>
      }
      isTimed={false}
      onOpen={openArmySheet}
      isCrowded={flanks.others.length > 0}
      side="far"
      stand={stands?.far}
      view={flanks.far}
      viewerTeam={viewerTeam}
      words={words?.far}
    >
      <OtherArmies onOpen={openArmySheet} viewerTeam={viewerTeam} views={flanks.others} />
      {isPhone ? null : (
        <>
          <TileWindow />
          {far}
        </>
      )}
    </ArmySide>
  );

  const orderOptions = unitActions?.options;
  const ordersClearance = useCallback(
    (tilePx: number) => menuClearance(tilePx, orderOptions),
    [orderOptions],
  );
  const ordersMenu = hasOrders ? (
    <UnitActionMenu
      key={unitActions.options.map((option) => option.name).join("|")}
      aim={unitActions.aim ?? undefined}
      anchor={unitActions.anchor ?? null}
      anchorClearance={ordersClearance}
      anchorTile={unitActions.destination}
      armed={unitActions.armed ?? undefined}
      attacker={unitActions.attacker ?? undefined}
      onChoose={(index) => ask(runner.chooseUnitAction(index), "The order could not be given.")}
      onCover={coverBoard}
      onDismiss={(how) =>
        runner.dismissUnitAction(how).catch((cause: unknown) => {
          console.error("Error dismissing the orders:", cause);
          return true;
        })
      }
      onHighlight={(index) =>
        ask(runner.highlightUnitAction(index), "The order could not be shown.")
      }
      onRestoreFocus={focus}
      opensWithCaret={unitActions.opensWithCaret}
      options={unitActions.options}
      preselected={unitActions.preselected ?? undefined}
      presentation={isPhone ? "dock" : "board"}
    />
  ) : null;
  // The phone sheet keeps its last site while it leaves, so its exit plays.
  const buildSheet = useLeaving(isPhone && site ? production : null);
  const renderBuildMenu = (
    menu: NonNullable<typeof production>,
    presentation: "sheet" | "board",
    isOpen = true,
  ) => (
    <BuildMenu
      key={`${menu.site.x},${menu.site.y}`}
      factionCode={factionCode}
      funds={active?.stats.funds ?? null}
      isOpen={isOpen}
      menu={menu}
      onBuild={(unit, position) => {
        order({ type: "build", position, unit_type: unit });
        setProduction(null);
      }}
      onDismiss={() => setProduction(null)}
      onRestoreFocus={focus}
      presentation={presentation}
    />
  );

  const dock = (
    <PhoneDock factionCode={own ? factionCode : null}>
      {power.armed !== null && active && mode !== "side" ? (
        <ArmedPower entry={active} level={power.armed} />
      ) : null}
      {attackPreview !== null && !hasOrders && power.armed === null ? (
        <PhoneTargets
          entry={active}
          key={mode}
          onAim={nameTarget}
          onCover={mode === "side" ? undefined : coverByTargets}
          preview={attackPreview}
        />
      ) : null}
      <DockRow>
        {active ? (
          <>
            <DockSlots
              end={mode === "side" || isOver ? null : endTurnKey("dock")}
              main={goKey ?? dockKeys}
              middle={
                power.armed !== null ? (
                  <DockStopKey label="Cancel" onPress={power.letGo} />
                ) : isSelecting && !site ? (
                  <DockStopKey
                    label={inspectedUnit.commanded ? "Deselect" : "Let go"}
                    onPress={() => press("Escape")}
                  />
                ) : mode === "side" ? null : (
                  <DockPowerKey
                    entry={active}
                    onArm={power.strongest ? () => power.arm(power.strongest!) : undefined}
                    onOpen={openNear && (() => openNear(active.playerId))}
                  />
                )
              }
            />
            {dockEnd}
          </>
        ) : (
          <WaitCell>
            {failure || engineFailure
              ? ""
              : mover
                ? `${mover.army.name}'s turn`
                : "Loading the board"}
          </WaitCell>
        )}
      </DockRow>
    </PhoneDock>
  );

  const notice = engineFailure ? (
    <EngineFailedNotice failure={engineFailure} lost={lost} />
  ) : failure ? (
    failure
  ) : error ? (
    <MatchNotice
      action={<Button label="OK" onClick={asks.clear} variant="secondary" />}
      title={error}
    />
  ) : isImmersiveNotice ? (
    <ImmersiveNoticeLine css={styles.line} />
  ) : null;
  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;
  return (
    <SheetArmy value={own ? factionCode : null}>
      <MatchFrame
        boardWidth={layout.mode === "box" ? (layout.box?.width ?? null) : null}
        dock={dock}
        far={farSide}
        floating={
          <PhoneBoardKeys
            back={back}
            day={roster?.day ?? null}
            isReady={hasBoardView && !hasOrders}
            lift={targetsRise}
            onMenu={() => setIsMenuOpen(true)}
            onTile={() => setIsTileSheetOpen(true)}
            runner={runner}
          />
        }
        fullscreenMode={fullscreenMode}
        heading={mover ? `${mover.army.name}'s turn` : title}
        label={title}
        mode={mode}
        moment={<MatchMoment names="all" nearSeat={own?.playerId ?? null} yourSeat={seat} />}
        near={nearSide}
        orders={isPhone ? ordersMenu : null}
        scoreline={
          scoreline ?? (
            <Scoreline
              flanks={flanks}
              isLit={(view) => view.army.isActive}
              isOver={false}
              onOpen={openArmySheet}
              viewerTeam={viewerTeam}
            />
          )
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            canvasContainerRef={canvasContainerRef}
            isOpened={isOpened}
            layout={layout}
            notice={notice}
            overlay={
              <>
                {overlay}
                {isPhone ? null : (
                  <>
                    {ordersMenu}
                    {production ? renderBuildMenu(production, "board") : null}
                    <BoardForecast entry={active} />
                  </>
                )}
              </>
            }
            tableRef={tableRef}
            yourSeat={seat}
            waiting={failure || engineFailure ? null : "Loading the board"}
          />
        }
      />
      {buildSheet.value ? renderBuildMenu(buildSheet.value, "sheet", buildSheet.isOpen) : null}
      <ModalSheet isOpen={isMenuOpen} onOpenChange={setIsMenuOpen} title={title} width={360}>
        {menu?.(() => setIsMenuOpen(false))}
        {isFullscreenEnabled ? (
          <MenuRow
            icon={<IconFullScreen size={16} />}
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
        onActivate={sheetView?.isViewer ? activate : undefined}
        onOpenChange={setIsArmySheetOpen}
        view={sheetView}
      />
      <TileSheet isOpen={isTileSheetOpen} onOpenChange={setIsTileSheetOpen} />
      <KeysHelp board="play" />
    </SheetArmy>
  );
}

const styles = {
  keys: css.raw({ display: "flex", gap: "0", marginInlineStart: "auto" }),
  line: css.raw({ minBlockSize: "44px", paddingInline: "3", backgroundColor: "ink.900" }),
};
