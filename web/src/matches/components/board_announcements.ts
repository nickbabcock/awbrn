import type { RefusalReason, UnitKind } from "#/wasm/awbrn_wasm.js";
import { getFactionByCode } from "#/factions.ts";
import { unitName } from "#/matches/unit_rules.ts";
import type { ActionSummary } from "#/matches/components/turn_log.ts";

/**
 * What the board says to a screen reader. The board is a canvas, so anything
 * it shows by drawing alone is said here, in one polite voice per kind.
 */

/** A tile as the log writes it, counted from 1. */
export function tileWords(tile: { x: number; y: number }): string {
  return `${tile.x + 1}, ${tile.y + 1}`;
}

/** Whose turn it is now, and the day. */
export function turnWords(turn: { day: number; name: string; isViewer: boolean }): string {
  return `${turn.isViewer ? "Your turn" : `${turn.name}'s turn`}, day ${turn.day}.`;
}

/** The turn passed from `from` to `to`; the viewer's own turn ending is said as such. */
export function turnPassedWords(
  from: { name: string; isViewer: boolean } | null,
  to: { day: number; name: string; isViewer: boolean },
): string {
  const now = turnWords(to);
  if (from === null) return now;
  return from.isViewer ? `Turn ended. ${now}` : `${from.name} ended the turn. ${now}`;
}

/**
 * Whether a turn began between two moments of a replay: the seat changed, or
 * the day did, as one army alone can end its turn and begin its next.
 */
export function turnBegan(
  from: { day: number; activePlayerId: number | null },
  now: { day: number; activePlayerId?: number | null },
): boolean {
  return (now.activePlayerId ?? null) !== from.activePlayerId || now.day !== from.day;
}

/** Why the board would not take a unit somewhere, by the engine's reason. */
const REFUSAL_REASONS: Record<RefusalReason, string> = {
  occupiedByAlly: "a unit of your side is there",
  cannotJoin: "it cannot join the unit there",
  cannotLoad: "the transport there has no room",
  noOrders: "it would have no orders there",
};

/** A refused move: where, and why. */
export function refusalWords(refusal: { x: number; y: number; reason: RefusalReason }): string {
  return `Cannot move to ${tileWords(refusal)}: ${REFUSAL_REASONS[refusal.reason]}.`;
}

/** The board's scale, once a zoom settles. */
export function scaleWords(scale: string): string {
  return `Zoom ${scale}.`;
}

/** An archive starting or stopping playing itself, or its pace changing. */
export function playbackWords(
  from: { playing: boolean; speed: number },
  to: { playing: boolean; speed: number },
): string | null {
  if (from.playing !== to.playing) return to.playing ? `Playing at ${to.speed}×.` : "Paused.";
  if (from.speed !== to.speed) return `Speed ${to.speed}×.`;
  return null;
}

/**
 * Where a replay has landed, said once it holds still: the action that
 * reached it, as its log line says it; the turn that began on the way, if one
 * did; and how far in, unless the scrubber in hand already says so.
 */
export function replayMomentWords(moment: {
  index: number;
  total: number;
  day: number;
  summary: ActionSummary | null;
  /** Who took the action reaching this moment. */
  actor: string | null;
  /** Whose turn began on the way here, or null when the turn is the same. */
  turnHolder: string | null;
  /** Whether the day is news: after a jump, rather than a step. */
  isDaySaid: boolean;
  /** Whether to say `k of n`, which a focused scrubber says itself. */
  isPositionSaid: boolean;
}): string {
  const parts: string[] = [];
  if (moment.index === 0) parts.push("The start.");
  else if (moment.summary) parts.push(`${summaryWords(moment.summary)}.`);
  else if (moment.actor) parts.push(`${moment.actor} acted.`);
  if (moment.turnHolder !== null) {
    // The turn says its day, so the day is not said twice.
    parts.push(turnWords({ day: moment.day, name: moment.turnHolder, isViewer: false }));
  } else if (moment.isDaySaid) {
    parts.push(`Day ${moment.day}.`);
  }
  if (moment.isPositionSaid) parts.push(`${moment.index} of ${moment.total}.`);
  return parts.join(" ");
}

/** The tile under the keyboard's cursor, and the unit on it. */
export function cursorWords(tile: {
  x: number;
  y: number;
  terrainName: string;
  terrainOwner?: string | undefined;
  unit?: { unit: UnitKind; factionCode: string; health: number | undefined } | undefined;
}): string {
  const terrain = tile.terrainOwner ? `${tile.terrainOwner} ${tile.terrainName}` : tile.terrainName;
  const parts = [`${tileWords(tile)}: ${terrain}.`];
  const unit = tile.unit;
  if (unit) {
    const army = getFactionByCode(unit.factionCode)?.displayName;
    const health = unit.health === undefined ? "" : `, ${unit.health} HP`;
    parts.push(`${army ? `${army} ` : ""}${unitName(unit.unit)}${health}.`);
  }
  return parts.join(" ");
}

/**
 * An action in a live match, as it lands: who took it, unless it was the
 * viewer, and what it was, as its log line says it.
 */
export function seenActionWords(summary: ActionSummary, actor: string | null): string {
  return actor === null ? `${summaryWords(summary)}.` : `${actor}: ${summaryWords(summary)}.`;
}

/** An action as its log line says it: the verb, the unit and the tile. */
export function summaryWords(summary: ActionSummary): string {
  const unit = summary.unit ? ` ${unitWord(summary.unit)}` : "";
  const at = summary.tile ? ` at ${tileWords(summary.tile)}` : "";
  return `${summary.verb}${unit}${at}`;
}

function unitWord(unit: UnitKind): string {
  return unitName(unit);
}
