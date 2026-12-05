import { create } from "zustand";
import type {
  AreaStrikesPreviewed,
  AttackPreviewChanged,
  BoardView,
  PlannerSelectedUnit,
  ReplayPositionChanged,
  ReplayViewpointChanged,
  PlayerRosterSnapshot,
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
      }),
  },
}));

export const useGameActions = () => useGameStore((state) => state.actions);
