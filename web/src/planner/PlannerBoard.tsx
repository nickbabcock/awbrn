import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  isField,
  pressBoardKey,
  useCanvasCourierSurface,
  usePageBoardKeys,
} from "#/canvas_courier/index.ts";
import { Select } from "#/ui/Select.tsx";
import { EngineFailedNotice, PlannerNoBoardNotice } from "#/components/FailureNotices.tsx";
import { ImmersiveNoticeLine, useImmersiveNotice } from "#/components/GameFullscreen.tsx";
import { TileSheet, TileWindow } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useEngineFailure } from "#/engine/runtime_context.tsx";
import { useGameStore } from "#/engine/store.ts";
import type { PlannerLuck } from "#/engine/worker_module.ts";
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
import { AnimationsSwitch } from "#/matches/components/AnimationsSwitch.tsx";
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
import { armyGround, SheetArmy } from "#/ui/army.ts";
import { Button } from "#/ui/Button.tsx";
import {
  IconBack,
  IconFullScreen,
  IconKeyboard,
  IconMore,
  IconRedo,
  IconUndo,
} from "#/ui/icons.tsx";
import { MenuRow, ModalSheet } from "#/ui/ModalSheet.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { PlannerMissiles } from "./PlannerMissiles.tsx";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

type PlannerEdit = Parameters<GameRunner["editPlanner"]>[0];

/** The luck that planner attacks roll, by its label. */
const LUCK_OPTIONS: { label: string; value: PlannerLuck }[] = [
  { label: "Low luck", value: "low" },
  { label: "Average luck", value: "average" },
  { label: "High luck", value: "high" },
];

/** The visible HP a unit can be given, highest first. */
const HP_OPTIONS = Array.from({ length: 10 }, (_, index) => String(10 - index));

/**
 * A turn being planned, in the match's own frame. Every army is the player's:
 * the one to move stands on the near side.
 */
export function PlannerBoard({
  boardCount,
  failure,
  isAfterStrikes,
  luck,
  onAfterStrikes,
  onClose,
  onLuck,
  preview,
  runner,
  title,
}: {
  /** Counts the boards opened: each opens its view afresh. */
  boardCount: number;
  /** Why there is no board. */
  failure: string | null;
  /** Units show the HP the missiles leave them. */
  isAfterStrikes: boolean;
  luck: PlannerLuck;
  onAfterStrikes: (isOn: boolean) => void;
  /** Back to the setup. */
  onClose: () => void;
  onLuck: (luck: PlannerLuck) => void;
  /** Chooses the army whose missiles the board shows, where one has any. */
  preview: ReactNode;
  runner: GameRunner;
  title: string;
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
  const areaStrikes = useGameStore((state) => state.areaStrikes);
  const selection = useGameStore((state) => state.plannerSelection);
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
  const [error, setError] = useState<string | null>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isTileSheetOpen, setIsTileSheetOpen] = useState(false);
  // The army stays in the sheet while it closes, so its exit can play.
  const [sheetArmyId, setSheetArmyId] = useState<number | null>(null);
  const [isArmySheetOpen, setIsArmySheetOpen] = useState(false);
  const openArmySheet = (playerId: number) => {
    setSheetArmyId(playerId);
    setIsArmySheetOpen(true);
  };

  // The board takes the keys once it is drawn.
  useEffect(() => {
    if (hasBoardView) focus();
  }, [focus, hasBoardView]);

  const ask = useCallback((request: Promise<unknown>, fallback: string) => {
    setError(null);
    void request.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : fallback),
    );
  }, []);
  const order = useCallback(
    (command: PlayerCommand) => {
      const given = runner.plannerOrder(command).catch((cause: unknown) => {
        // The board is waiting on the order it gave: put it back, as a match
        // does when its host refuses one.
        void runner.rejectPendingCommand().catch((rejection: unknown) => {
          console.error("Error restoring the board after a refused order:", rejection);
        });
        throw cause;
      });
      ask(given, "The order could not be given.");
    },
    [ask, runner],
  );
  const edit = useCallback(
    (change: PlannerEdit) =>
      ask(runner.editPlanner(change), "The planner board could not be changed."),
    [ask, runner],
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

  // Undo and redo work anywhere on the page but in a text field, where they
  // edit the text.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (isField(event.target)) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      edit({ type: key === "y" || event.shiftKey ? "redo" : "undo" });
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [edit]);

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
          isViewer: isActive,
        };
      }),
    [roster],
  );
  const flanks = pickFlanks(views, roster?.activePlayerId ?? null);
  const active = flanks.near?.army.isActive ? flanks.near.army.entry : null;
  const viewerTeam = teamFromId(active?.team);
  const factionCode = active?.displayFactionCode ?? "os";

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
    isOver: false,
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
    ) : white === "nextUnit" || white === "nextBase" ? (
      <GoKey
        hint="E"
        key="go"
        label={white === "nextUnit" ? "Next unit" : "Next base"}
        onPress={() => press("KeyE")}
        ref={power.goKeyRef}
      />
    ) : null;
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
  const canUndo = areaStrikes?.canUndo ?? false;
  const canRedo = areaStrikes?.canRedo ?? false;
  const undoKey = (
    <InkIconKey
      icon={IconUndo}
      isDisabled={!canUndo}
      label="Undo"
      onPress={() => edit({ type: "undo" })}
    />
  );

  /** What only a plan has: its luck, the unit in hand as it might be, and the missiles. */
  const tools = (
    <Stack gap="3">
      <Select
        label="Attack luck"
        onChange={(value) => {
          const option = LUCK_OPTIONS.find((item) => item.label === value);
          if (!option) return;
          onLuck(option.value);
          ask(runner.setPlannerLuck(option.value), "The planner luck could not be set.");
        }}
        options={LUCK_OPTIONS.map((item) => item.label)}
        size="sm"
        value={LUCK_OPTIONS.find((item) => item.value === luck)?.label ?? ""}
      />
      {selection ? (
        <HStack align="flex-end" gap="2">
          <div className={css({ display: "flex", flexDirection: "column" }, styles.fill)}>
            <Select
              label={`${selection.unitName}'s HP`}
              onChange={(value) =>
                edit({ type: "setHp", unitId: selection.unitId, hp: Number(value) })
              }
              options={HP_OPTIONS}
              size="sm"
              value={String(selection.hp)}
            />
          </div>
          <Button
            label="Remove"
            onClick={() => edit({ type: "delete", unitId: selection.unitId })}
            size="sm"
            variant="secondary"
          />
        </HStack>
      ) : null}
      {preview}
      <PlannerMissiles
        isAfterStrikes={isAfterStrikes}
        onAfterStrikes={(isOn) => {
          onAfterStrikes(isOn);
          ask(runner.setPlannerAfterStrikes(isOn), "The board could not show that view.");
        }}
      />
    </Stack>
  );

  const back = (
    <Button
      icon={<IconBack size={24} />}
      isIconOnly
      label="Back to the setup"
      onClick={onClose}
      variant="ghost"
      css={styles.back}
    />
  );
  const near = (
    <ArmySide
      foot={
        <>
          {isPhone ? null : (
            <HStack gap="1.5">
              {undoKey}
              <InkIconKey
                icon={IconRedo}
                isDisabled={!canRedo}
                label="Redo"
                onPress={() => edit({ type: "redo" })}
              />
              <Button
                isDisabled={!canUndo && !canRedo}
                label="Reset"
                onClick={() => edit({ type: "reset" })}
                variant="secondary"
                css={css.raw(quietKey.outline, styles.fill)}
              />
            </HStack>
          )}
          {mode === "side" ? null : goKey}
          {endTurnKey("flank")}
        </>
      }
      gain={aim?.charge?.attacker}
      head={<DayHead back={back} day={roster?.day ?? null} />}
      isTimed={false}
      onOpen={openArmySheet}
      power={power}
      side="near"
      view={flanks.near}
      viewerTeam={viewerTeam}
    >
      {power.armed === null ? (
        <IdleUnits
          factionCode={factionCode}
          idle={idle}
          onShow={(tile) => ask(runner.centerOn(tile), "The unit could not be shown.")}
        />
      ) : null}
    </ArmySide>
  );
  const far = (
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
            icon={IconMore}
            label="Planner menu"
            onPress={() => setIsMenuOpen(true)}
            css={matchKeyStyles.bare}
          />
        </div>
      }
      isTimed={false}
      onOpen={openArmySheet}
      isCrowded={flanks.others.length > 0}
      side="far"
      view={flanks.far}
      viewerTeam={viewerTeam}
    >
      <OtherArmies onOpen={openArmySheet} viewerTeam={viewerTeam} views={flanks.others} />
      {isPhone ? null : (
        <>
          <TileWindow />
          {flanks.far ? (
            <div
              className={css({ display: "flex", flexDirection: "column" }, armyGround, styles.side)}
              data-army={flanks.far.army.entry.displayFactionCode}
            >
              {tools}
            </div>
          ) : null}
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
    <PhoneDock factionCode={active ? factionCode : null}>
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
              end={mode === "side" ? null : endTurnKey("dock")}
              main={goKey}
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
                    onOpen={() => openArmySheet(active.playerId)}
                  />
                )
              }
            />
            <div className={css(styles.undo)}>{undoKey}</div>
          </>
        ) : (
          <WaitCell>{failure || engineFailure ? "" : "Loading the board"}</WaitCell>
        )}
      </DockRow>
    </PhoneDock>
  );

  const notice = engineFailure ? (
    <EngineFailedNotice
      failure={engineFailure}
      lost="Your file must be chosen and the board set up again."
    />
  ) : failure ? (
    <PlannerNoBoardNotice words={failure} />
  ) : error ? (
    <MatchNotice
      action={<Button label="OK" onClick={() => setError(null)} variant="secondary" />}
      title={error}
    />
  ) : isImmersiveNotice ? (
    <ImmersiveNoticeLine css={styles.line} />
  ) : null;
  const sheetView = views.find((view) => view.army.entry.playerId === sheetArmyId) ?? null;
  const fromMenu = (act: () => void) => () => {
    setIsMenuOpen(false);
    act();
  };

  return (
    <SheetArmy value={active ? factionCode : null}>
      <MatchFrame
        boardWidth={layout.mode === "box" ? (layout.box?.width ?? null) : null}
        dock={dock}
        far={far}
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
        heading={active ? `${active.displayFactionName}'s turn` : title}
        label={title}
        mode={mode}
        moment={<MatchMoment names="all" nearSeat={flanks.near?.army.entry.playerId ?? null} />}
        near={near}
        orders={isPhone ? ordersMenu : null}
        scoreline={
          <Scoreline
            flanks={flanks}
            isLit={(view) => view.army.isActive}
            isOver={false}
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
            notice={notice}
            overlay={
              isPhone ? null : (
                <>
                  {ordersMenu}
                  {production ? renderBuildMenu(production, "board") : null}
                  <BoardForecast entry={active} />
                </>
              )
            }
            tableRef={tableRef}
            waiting={failure || engineFailure ? null : "Loading the board"}
          />
        }
      />
      {buildSheet.value ? renderBuildMenu(buildSheet.value, "sheet", buildSheet.isOpen) : null}
      <ModalSheet isOpen={isMenuOpen} onOpenChange={setIsMenuOpen} title={title} width={360}>
        {isPhone ? (
          <>
            <div className={css(styles.menuTools)}>{tools}</div>
            <MenuRow
              icon={<IconRedo size={16} />}
              isDisabled={!canRedo}
              label="Redo"
              onClick={fromMenu(() => edit({ type: "redo" }))}
            />
            <MenuRow
              icon={<IconUndo size={16} />}
              isDisabled={!canUndo && !canRedo}
              label="Undo everything"
              onClick={fromMenu(() => edit({ type: "reset" }))}
            />
            {isFullscreenEnabled ? (
              <MenuRow
                icon={<IconFullScreen size={16} />}
                label={isFullscreen ? "Exit full screen" : "Full screen"}
                onClick={fromMenu(isFullscreen ? exitFullscreen : enterFullscreen)}
              />
            ) : null}
          </>
        ) : (
          <MenuRow
            icon={<IconKeyboard size={16} />}
            label="Keys"
            onClick={fromMenu(openKeysHelp)}
          />
        )}
        <AnimationsSwitch />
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
  back: css.raw({
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: { base: "44px", _coarse: "44px" },
    paddingInline: "0",
    color: "inherit",
  }),
  keys: css.raw({ display: "flex", gap: "0", marginInlineStart: "auto" }),
  fill: css.raw({ flexGrow: "1", minInlineSize: "0" }),
  side: css.raw({
    flexShrink: "1",
    minBlockSize: "0",
    marginBlockStart: "auto",
    overflowY: "auto",
  }),
  menuTools: css.raw({ display: "flex", flexDirection: "column", padding: "3" }),
  undo: css.raw({ display: "flex", flexDirection: "column", alignSelf: "center", flexShrink: "0" }),
  line: css.raw({ minBlockSize: "44px", paddingInline: "3", backgroundColor: "ink.900" }),
};
