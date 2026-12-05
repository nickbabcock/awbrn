import { create } from "zustand";
import type {
  AreaStrikesPreviewed,
  AttackPreviewChanged,
  BoardMoment,
  BoardView,
  PlannerSelectedUnit,
  ReplayPositionChanged,
  ReplayViewpointChanged,
  PlayerRosterSnapshot,
  RefusalReason,
  ProductionOptionsChanged,
  HoveredTile,
  InspectedUnitReadout,
  TurnReadinessChanged,
  UnitActionsChanged,
} from "#/wasm/awbrn_wasm.js";

interface GameState {
  currentDay: number;
  playerRoster: PlayerRosterSnapshot | null;
  productionOptions: ProductionOptionsChanged | null;
  hoveredTile: HoveredTile | null;
  /** The orders offered at a proposed destination, or null when none is. */
  turnReadiness: TurnReadinessChanged | undefined;
  unitActions: UnitActionsChanged | null;
  /** What the pointer is aimed at costs both sides, or null when it aims at nothing. */
  attackPreview: AttackPreviewChanged | null;
  /** What the unit being read reaches, or null when none is being read. */
  inspectedUnit: InspectedUnitReadout | null;
  /** Where the viewer is standing in a loaded archive, or null without one. */
  replayPosition: ReplayPositionChanged | null;
  /**
   * Whose eyes a loaded archive is being watched through, or null before the
   * engine has said. The engine owns this: the board's own keys change the
   * viewpoint too, so a page that kept its own copy would disagree with the
   * board the moment one was pressed.
   */
  replayViewpoint: ReplayViewpointChanged | null;
  /** Whether the loaded archive was played in fog, so a viewpoint changes what is seen. */
  replayFog: boolean;
  /** Where the previewed super power strikes on a move planner board. */
  areaStrikes: AreaStrikesPreviewed | null;
  /** The unit selected on a move planner board, or null without one. */
  plannerSelection: PlannerSelectedUnit | null;
  /** What the camera shows of the board, or null before a board has drawn. */
  boardView: BoardView | null;
  /**
   * A press of Whole map the engine has not answered yet: the engine's count
   * of asks when it was pressed (`BoardView.wholeMapAsks`), or null. It is
   * the board's, and goes with it: the next match's board opens as a fresh
   * load would, not still asking for the whole map.
   */
  wholeMapAsked: number | null;
  /** The last tile the board would not send a unit to, and why, or null. */
  refusal: BoardRefusal | null;
  /**
   * The last turn that began or power that went up as the board showed it,
   * or null. `count` tells two alike apart.
   */
  moment: (BoardMoment & { count: number }) | null;
  /** How many moments every board so far has marked. */
  momentCount: number;
  /** What the player's step backs have put away, every board so far. */
  stepBacks: BoardStepBacks;
}

/**
 * A tile the board would not send a unit to, and the engine's reason why;
 * `count` tells two refusals of one tile apart.
 */
export interface BoardRefusal {
  x: number;
  y: number;
  reason: RefusalReason;
  count: number;
}

/**
 * What step backs put away, as the engine reported them. Counted rather
 * than kept as the last, so the orders and the unit put away together are
 * both told.
 */
export interface BoardStepBacks {
  /** How many closed the orders. */
  orders: number;
  /** How many let a unit go. */
  units: number;
  /** The unit the last of those let go, as it was read. */
  letGo: InspectedUnitReadout | null;
}

interface GameActions {
  setCurrentDay: (day: number) => void;
  setPlayerRoster: (playerRoster: PlayerRosterSnapshot | null) => void;
  setProductionOptions: (productionOptions: ProductionOptionsChanged | null) => void;
  setHoveredTile: (hoveredTile: HoveredTile | null) => void;
  setTurnReadiness: (turnReadiness: TurnReadinessChanged | undefined) => void;
  setUnitActions: (unitActions: UnitActionsChanged | null) => void;
  setAttackPreview: (attackPreview: AttackPreviewChanged | null) => void;
  setInspectedUnit: (inspectedUnit: InspectedUnitReadout | null) => void;
  setReplayPosition: (replayPosition: ReplayPositionChanged | null) => void;
  setReplayViewpoint: (replayViewpoint: ReplayViewpointChanged | null) => void;
  setReplayFog: (replayFog: boolean) => void;
  setAreaStrikes: (areaStrikes: AreaStrikesPreviewed | null) => void;
  setPlannerSelection: (plannerSelection: PlannerSelectedUnit | null) => void;
  setBoardView: (boardView: BoardView | null) => void;
  setWholeMapAsked: (wholeMapAsked: number | null) => void;
  refuse: (refusal: Omit<BoardRefusal, "count">) => void;
  markMoment: (moment: BoardMoment) => void;
  /** Forget the last moment: the board it was marked on is gone. */
  clearMoment: () => void;
  stepBack: (letGo: InspectedUnitReadout | null) => void;
  reset: () => void;
}

export const useGameStore = create<GameState & { actions: GameActions }>((set) => ({
  currentDay: 1,
  playerRoster: null,
  productionOptions: null,
  hoveredTile: null,
  turnReadiness: undefined,
  unitActions: null,
  attackPreview: null,
  inspectedUnit: null,
  replayPosition: null,
  replayViewpoint: null,
  replayFog: false,
  areaStrikes: null,
  plannerSelection: null,
  boardView: null,
  wholeMapAsked: null,
  refusal: null,
  moment: null,
  momentCount: 0,
  stepBacks: { orders: 0, units: 0, letGo: null },
  actions: {
    setCurrentDay: (day) => set({ currentDay: day }),
    setPlayerRoster: (playerRoster) => set({ playerRoster }),
    setProductionOptions: (productionOptions) => set({ productionOptions }),
    setHoveredTile: (hoveredTile) => set({ hoveredTile }),
    setTurnReadiness: (turnReadiness) => set({ turnReadiness }),
    setUnitActions: (unitActions) => set({ unitActions }),
    setAttackPreview: (attackPreview) => set({ attackPreview }),
    setInspectedUnit: (inspectedUnit) => set({ inspectedUnit }),
    setReplayPosition: (replayPosition) => set({ replayPosition }),
    setReplayViewpoint: (replayViewpoint) => set({ replayViewpoint }),
    setReplayFog: (replayFog) => set({ replayFog }),
    setAreaStrikes: (areaStrikes) => set({ areaStrikes }),
    setPlannerSelection: (plannerSelection) => set({ plannerSelection }),
    setBoardView: (boardView) => set({ boardView }),
    setWholeMapAsked: (wholeMapAsked) => set({ wholeMapAsked }),
    refuse: (refusal) =>
      set((state) => ({ refusal: { ...refusal, count: (state.refusal?.count ?? 0) + 1 } })),
    markMoment: (moment) =>
      set((state) => {
        const count = state.momentCount + 1;
        return { moment: { ...moment, count }, momentCount: count };
      }),
    // The count goes on, so a moment on the next board is told apart from
    // one a page saw on the last.
    clearMoment: () => set((state) => (state.moment === null ? state : { moment: null })),
    // The counts go on across boards, as the moments' does.
    stepBack: (letGo) =>
      set(({ stepBacks }) => ({
        stepBacks:
          letGo === null
            ? { ...stepBacks, orders: stepBacks.orders + 1 }
            : { ...stepBacks, units: stepBacks.units + 1, letGo },
      })),
    reset: () =>
      set({
        currentDay: 1,
        playerRoster: null,
        productionOptions: null,
        hoveredTile: null,
        turnReadiness: undefined,
        unitActions: null,
        attackPreview: null,
        inspectedUnit: null,
        replayPosition: null,
        replayViewpoint: null,
        replayFog: false,
        areaStrikes: null,
        plannerSelection: null,
        boardView: null,
        wholeMapAsked: null,
        refusal: null,
        moment: null,
      }),
  },
}));

export const useGameActions = () => useGameStore((state) => state.actions);
