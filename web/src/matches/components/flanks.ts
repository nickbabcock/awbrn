import type { ArmyView } from "#/matches/components/Armies.tsx";

/** The two armies that stand beside the board, and the rest. */
export interface Flanks {
  near: ArmyView | null;
  far: ArmyView | null;
  /** The other armies: those still playing in the order they move next, then those out. */
  others: ArmyView[];
}

/**
 * Which armies stand beside the board. The near side is yours, or the first
 * army's for somebody watching, and does not change as the turn passes. The
 * far side is whoever is moving, or while you are, whoever moves next.
 */
export function pickFlanks(views: readonly ArmyView[], moverSlot: number | null): Flanks {
  const near = views.find((view) => view.isViewer) ?? views[0] ?? null;
  const moverIndex = views.findIndex((view) => view.army.entry.playerId === moverSlot);
  const from = Math.max(moverIndex, 0);
  const inTurn = [...views.slice(from), ...views.slice(0, from)].filter((view) => view !== near);
  const queue = [
    ...inTurn.filter((view) => !view.army.entry.eliminated),
    ...inTurn.filter((view) => view.army.entry.eliminated),
  ];
  return { near, far: queue[0] ?? null, others: queue.slice(1) };
}
