import { create } from "zustand";
import type {
  AreaStrikesPreviewed,
  AttackAim,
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
  UnitActionsMenu,
} from "#/wasm/awbrn_wasm.js";

/** What the store holds of one board, as it stands before the board says anything. */
interface BoardState {
  currentDay: number;
  playerRoster: PlayerRosterSnapshot | null;
  productionOptions: ProductionOptionsChanged | null;
  hoveredTile: HoveredTile | null;
  turnReadiness: TurnReadinessChanged | undefined;
  /** The orders offered at a proposed destination, or null when none is. */
  unitActions: UnitActionsMenu | null;
  /** What the pointer is aimed at costs both sides, or null when it aims at nothing. */
  attackPreview: AttackAim | null;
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
   * Why the board asked for last could not be loaded, as the engine said
   * after it took it, or null. The engine then holds no board.
   */
  boardFailure: string | null;
  /**
   * Whether a press of Whole map waits for the engine to take it. It is the
   * board's, and goes with it: the next match's board opens as a fresh load
   * would, not still asking for the whole map.
   */
  wholeMapAsked: boolean;
  /** The last tile the board would not send a unit to, and why, or null. */
  refusal: BoardRefusal | null;
  /**
   * The last turn that began or power that went up as the board showed it,
   * or null. `count` tells two alike apart.
   */
  moment: (BoardMoment & { count: number }) | null;
}

/** Each board's state, with the counts that go on across boards. */
interface GameState extends BoardState {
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
  setUnitActions: (unitActions: UnitActionsMenu | null) => void;
  setAttackPreview: (attackPreview: AttackAim | null) => void;
  setInspectedUnit: (inspectedUnit: InspectedUnitReadout | null) => void;
  setReplayPosition: (replayPosition: ReplayPositionChanged | null) => void;
  setReplayViewpoint: (replayViewpoint: ReplayViewpointChanged | null) => void;
  setReplayFog: (replayFog: boolean) => void;
  setAreaStrikes: (areaStrikes: AreaStrikesPreviewed | null) => void;
  setPlannerSelection: (plannerSelection: PlannerSelectedUnit | null) => void;
  setBoardView: (boardView: BoardView | null) => void;
  setWholeMapAsked: (wholeMapAsked: boolean) => void;
  /**
   * A press of Whole map, waiting for the engine to take it. Returns what
   * lets it go once the engine has: it lets go only while no later press was
   * made, so an older press settling late leaves a newer one waiting.
   */
  askWholeMap: () => () => void;
  refuse: (refusal: Omit<BoardRefusal, "count">) => void;
  markMoment: (moment: BoardMoment) => void;
  /**
   * A board has opened: forget everything the last one said, which this one
   * says again of itself. A board that keeps the view, the same match sent
   * again, keeps the view the page was told of until it says its own.
   */
  beginBoard: (opened: { keepView: boolean }) => void;
  /** The board asked for could not be loaded: nothing of the last is shown. */
  failBoard: (reason: string) => void;
  /** Another board is asked for, so the last one's failure is no longer news. */
  forgetBoardFailure: () => void;
  stepBack: (letGo: InspectedUnitReadout | null) => void;
  /** Forget the board altogether, as for another match's, until one opens. */
  reset: () => void;
}

const BOARD_STATE = {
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
  boardFailure: null,
  wholeMapAsked: false,
  refusal: null,
  moment: null,
} satisfies BoardState;

/** Presses of Whole map, counted so each knows whether a later one came. */
let wholeMapAsks = 0;

export const useGameStore = create<GameState & { actions: GameActions }>((set) => ({
  ...BOARD_STATE,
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
    askWholeMap: () => {
      const ask = ++wholeMapAsks;
      set({ wholeMapAsked: true });
      return () => {
        if (ask === wholeMapAsks) set({ wholeMapAsked: false });
      };
    },
    refuse: (refusal) =>
      set((state) => ({ refusal: { ...refusal, count: (state.refusal?.count ?? 0) + 1 } })),
    markMoment: (moment) =>
      set((state) => {
        const count = state.momentCount + 1;
        return { moment: { ...moment, count }, momentCount: count };
      }),
    // The moments' count goes on, so a moment on the next board is told
    // apart from one a page saw on the last.
    beginBoard: ({ keepView }) =>
      set(({ boardView }) => ({ ...BOARD_STATE, boardView: keepView ? boardView : null })),
    // The counts go on across boards, as the moments' does.
    stepBack: (letGo) =>
      set(({ stepBacks }) => ({
        stepBacks:
          letGo === null
            ? { ...stepBacks, orders: stepBacks.orders + 1 }
            : { ...stepBacks, units: stepBacks.units + 1, letGo },
      })),
    failBoard: (reason) => set({ ...BOARD_STATE, boardFailure: reason }),
    forgetBoardFailure: () => set({ boardFailure: null }),
    reset: () => set(BOARD_STATE),
  },
}));

export const useGameActions = () => useGameStore((state) => state.actions);
