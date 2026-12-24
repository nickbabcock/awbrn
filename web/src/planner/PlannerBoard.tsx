import { Icon } from "@astryxdesign/core/Icon";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  pressBoardKey,
  useCanvasCourierSurface,
  usePageBoardKeys,
} from "#/canvas_courier/index.ts";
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
import { BoardTable } from "#/matches/components/BoardTable.tsx";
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
  overBoard,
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
import { useBoardCover } from "#/matches/components/useBoardCover.ts";
import { useLeaving } from "#/matches/components/useLeaving.ts";
import { whiteKey } from "#/matches/components/white_key.ts";
import { teamFromId } from "#/matches/teams.ts";
import { describeTurnResidue } from "#/matches/turn_residue.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { armyGround, SheetArmy } from "#/ui/armyGround.ts";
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
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { PlannerMissiles } from "./PlannerMissiles.tsx";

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
    canvasClassName: stylex.props(styles.gameCanvas).className ?? "",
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
  useOpeningView(runner, layout, boardCount);
  const coverBoard = useBoardCover(runner);
  const [targetsRise, setTargetsRise] = useState(0);
  const coverByTargets = useCallback(
    (top: number | null) => {
      const foot = canvasContainerRef.current?.getBoundingClientRect().bottom;
      setTargetsRise(top === null || foot === undefined ? 0 : Math.max(0, foot - top));
      coverBoard(top);
    },
    [canvasContainerRef, coverBoard],
  );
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
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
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
          isLive: true,
          isViewer: isActive,
        };
      }),
    [roster],
  );
  const flanks = pickFlanks(views, roster?.activePlayerId ?? null);
  const active = flanks.near?.army.isActive ? flanks.near.army.entry : null;
  const viewerTeam = teamFromId(active?.team);
  const factionCode = active?.displayFactionCode ?? "os";
  const nameOf = useCallback(
    (playerId: number | null) =>
      views.find((view) => view.army.entry.playerId === playerId)?.army.name ?? null,
    [views],
  );
  const ownerOf = useCallback(
    (code: string) =>
      views.find((view) => view.army.entry.actualFactionCode === code)?.army.name ?? null,
    [views],
  );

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
    <VStack gap={3}>
      <Selector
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
        <HStack align="end" gap={2}>
          <Stack xstyle={styles.fill}>
            <Selector
              label={`${selection.unitName}'s HP`}
              onChange={(value) =>
                edit({ type: "setHp", unitId: selection.unitId, hp: Number(value) })
              }
              options={HP_OPTIONS}
              size="sm"
              value={String(selection.hp)}
            />
          </Stack>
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
    </VStack>
  );

  const back = (
    <Button
      icon={<Icon icon={IconBack} size="lg" />}
      isIconOnly
      label="Back to the setup"
      onClick={onClose}
      variant="ghost"
      xstyle={styles.back}
    />
  );
  const near = (
    <ArmySide
      foot={
        <>
          {isPhone ? null : (
            <HStack gap={1.5}>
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
                xstyle={[quietKey.outline, styles.fill]}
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
      power={
        power.ready.length > 0
          ? { armed: power.armed, onArm: power.arm, onCancel: power.letGo }
          : undefined
      }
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
        <HStack gap={0} xstyle={styles.keys}>
          {isFullscreenEnabled ? (
            <FullscreenKey
              isFullscreen={isFullscreen}
              onEnter={enterFullscreen}
              onExit={exitFullscreen}
            />
          ) : null}
          <InkIconKey
            icon={isPhone ? IconMore : IconKeyboard}
            label={isPhone ? "Planner menu" : "Keys"}
            onPress={isPhone ? () => setIsMenuOpen(true) : openKeysHelp}
            xstyle={matchKeyStyles.bare}
          />
        </HStack>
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
            <Stack
              xstyle={[armyGround.ground(flanks.far.army.entry.displayFactionCode), styles.side]}
            >
              {tools}
            </Stack>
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
      isEnabled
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
      ownerOf={ownerOf}
      preselected={unitActions.preselected ?? undefined}
      presentation={isPhone ? "dock" : "board"}
    />
  ) : null;
  // The phone sheet keeps its last site while it leaves, so its exit plays.
  const buildSheet = useLeaving(isPhone && site ? production : null);
  const renderBuildMenu = (
    options: NonNullable<typeof production>,
    presentation: "sheet" | "board",
    isOpen = true,
  ) => (
    <BuildMenu
      key={`${options.site!.x},${options.site!.y}`}
      anchor={options.anchor ?? null}
      anchorClearance={menuClearance}
      anchorTile={options.site!}
      factionCode={factionCode}
      funds={active?.stats.funds ?? null}
      isEnabled
      isOpen={isOpen}
      onBuild={(unit: UnitKind) => {
        if (!isOpen) return;
        order({ type: "build", position: options.site!, unit_type: unit });
        setProduction(null);
      }}
      onDismiss={() => setProduction(null)}
      onRestoreFocus={focus}
      options={options.options}
      presentation={presentation}
      site={options.site!}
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
          ownerOf={ownerOf}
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
            <Stack xstyle={styles.undo}>{undoKey}</Stack>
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
    <ImmersiveNoticeLine xstyle={styles.line} />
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
        moment={
          <MatchMoment
            names="all"
            nameOf={nameOf}
            nearSeat={flanks.near?.army.entry.playerId ?? null}
            wordsStyle={overBoard}
          />
        }
        near={near}
        orders={isPhone ? ordersMenu : null}
        scoreline={
          <Scoreline
            flanks={flanks}
            isLit={(view) => view.army.isActive}
            onOpen={openArmySheet}
            viewerTeam={viewerTeam}
          />
        }
        surfaceRef={surfaceRef}
        table={
          <BoardTable
            canvasContainerRef={canvasContainerRef}
            layout={layout}
            notice={notice}
            overlay={
              isPhone ? null : (
                <>
                  {ordersMenu}
                  {production && site ? renderBuildMenu(production, "board") : null}
                  <BoardForecast entry={active} ownerOf={ownerOf} />
                </>
              )
            }
            tableRef={tableRef}
            waiting={failure || engineFailure ? null : "Loading the board"}
          />
        }
      />
      {buildSheet.value?.site
        ? renderBuildMenu(buildSheet.value, "sheet", buildSheet.isOpen)
        : null}
      <ModalSheet isOpen={isMenuOpen} onOpenChange={setIsMenuOpen} title={title} width={360}>
        <Stack xstyle={styles.menuTools}>{tools}</Stack>
        <MenuRow
          icon={<Icon icon={IconRedo} size="sm" />}
          isDisabled={!canRedo}
          label="Redo"
          onClick={fromMenu(() => edit({ type: "redo" }))}
        />
        <MenuRow
          icon={<Icon icon={IconUndo} size="sm" />}
          isDisabled={!canUndo && !canRedo}
          label="Undo everything"
          onClick={fromMenu(() => edit({ type: "reset" }))}
        />
        {isFullscreenEnabled ? (
          <MenuRow
            icon={<Icon icon={IconFullScreen} size="sm" />}
            label={isFullscreen ? "Exit full screen" : "Full screen"}
            onClick={fromMenu(isFullscreen ? exitFullscreen : enterFullscreen)}
          />
        ) : null}
      </ModalSheet>
      <ArmySheet
        hasMoney={isPhone || (sheetView !== flanks.near && sheetView !== flanks.far)}
        isOpen={isArmySheetOpen && sheetView !== null}
        onOpenChange={setIsArmySheetOpen}
        power={sheetView?.isViewer ? { activating: undefined, onActivate: activate } : undefined}
        view={sheetView}
      />
      <TileSheet isOpen={isTileSheetOpen} onOpenChange={setIsTileSheetOpen} />
      <KeysHelp board="play" />
    </SheetArmy>
  );
}

const styles = stylex.create({
  // While a resize waits for the engine's next frame, the last frame keeps
  // its shape, cropped about the middle, rather than being squashed.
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
  back: {
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: "44px",
    paddingInline: 0,
    color: "inherit",
  },
  keys: {
    marginInlineStart: "auto",
  },
  fill: {
    flexGrow: 1,
    minInlineSize: 0,
  },
  side: {
    flexShrink: 1,
    minBlockSize: 0,
    marginBlockStart: "auto",
    overflowY: "auto",
  },
  menuTools: {
    padding: spacingVars["--spacing-3"],
  },
  undo: {
    alignSelf: "center",
    flexShrink: 0,
  },
  line: {
    minBlockSize: "44px",
    paddingInline: spacingVars["--spacing-3"],
    backgroundColor: awbrnVars.ink900,
  },
});
