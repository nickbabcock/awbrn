import type { RefusalReason, UnitKind } from "#/wasm/awbrn_wasm.js";
import { getFactionByCode } from "#/factions.ts";
import { unitName } from "#/matches/unit_rules.ts";
import type { ActionSummary } from "#/matches/components/turn_log.ts";
import type { CombatSide, SeenOutcome } from "#/matches/components/transition_summary.ts";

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
  outOfRange: "it is out of reach",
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
  // What an army did is said of it, whichever way the step went.
  else if (moment.summary) {
    const actor = ARMY_VERBS.has(moment.summary.verb) ? moment.actor : null;
    parts.push(`${summaryWords(moment.summary, actor)}.`);
  } else if (moment.actor) parts.push(`${moment.actor} acted.`);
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
 * viewer, and what it was, as its log line says it, with what it came to.
 */
export function seenActionWords(
  summary: ActionSummary,
  actor: string | null,
  outcome: SeenOutcome | null = null,
): string {
  const attack = outcome?.type === "attack" ? attackWords(outcome, summary) : null;
  if (attack !== null) return actor === null ? attack : `${actor}: ${attack}`;
  const line = summaryWords(summary, actor);
  if (outcome?.type === "capture" && outcome.left !== null) {
    return `${line}: ${outcome.left} left.`;
  }
  if (outcome?.type === "hit" && !outcome.unit.isDestroyed && outcome.unit.after !== null) {
    return `${line}: ${outcome.unit.after} HP left.`;
  }
  return `${line}.`;
}

/**
 * An attack, said as it lands: who fired on what, the damage both ways and
 * what is left of each side. Null when the seat could not see the target.
 *
 * `Tank attacked Infantry at 14, 12: dealt 6, took 1. Infantry at 4 HP, your Tank at 9 HP.`
 * `Recon attacked your Infantry at 8, 7: dealt 5. Your Infantry destroyed.`
 *
 * To somebody watching, who holds no unit, each side is named by its army:
 * `Orange Star Infantry attacked Blue Moon Mech at 9, 8: dealt 4.`
 */
export function attackWords(
  outcome: Extract<SeenOutcome, { type: "attack" }>,
  summary: ActionSummary,
): string | null {
  const { attacker, defender } = outcome;
  // The seat always knows its own unit, if not always what became of it.
  if (defender.kind === null && !defender.isOwn) return null;
  const target = defender.kind === null ? "unit" : unitName(defender.kind);
  // The seat knows which of its units fired; anybody else's is named where
  // it was seen.
  const shooterKind = attacker.kind ?? summary.unit;
  const shooter = shooterKind ? unitName(shooterKind) : null;
  // Somebody watching is told whose each unit is by its army.
  const armyTarget = defender.army === undefined ? target : `${defender.army} ${target}`;
  const armyShooter =
    shooter === null || attacker.army === undefined ? shooter : `${attacker.army} ${shooter}`;
  // Two alike are told apart by whose each is, or, where neither is the
  // seat's and no army names them, by the part each played.
  const isSame = shooter === target;
  const isAlike =
    isSame &&
    !attacker.isOwn &&
    !defender.isOwn &&
    (attacker.army === undefined || defender.army === undefined);
  const subject = attacker.isOwn && isSame ? `Your ${target}` : (armyShooter ?? "A unit");
  const head = `${subject} attacked ${defender.isOwn ? "your " : ""}${armyTarget}`;
  const targetName = defender.isOwn ? `your ${target}` : isAlike ? "the target" : armyTarget;
  const shooterName = attacker.isOwn
    ? `your ${shooter ?? "unit"}`
    : isAlike || armyShooter === null
      ? "the attacker"
      : armyShooter;
  const dealt = loss(defender);
  const taken = loss(attacker);
  // A reply that cost nothing is not counted; a shot that did no harm says
  // so, before what the reply took, if anything.
  const figures = [
    dealt === null ? null : dealt === 0 ? "no damage" : `dealt ${dealt}`,
    taken === null || taken === 0 ? null : `took ${taken}`,
  ].filter((part) => part !== null);
  const left = [
    standing(defender, targetName),
    // The attacker's health is news only where the reply hurt it.
    taken === 0 || (taken === null && !attacker.isDestroyed && (attacker.after ?? 10) >= 10)
      ? null
      : standing(attacker, shooterName),
  ].filter((part) => part !== null);
  const place = outcome.tile ? ` at ${tileWords(outcome.tile)}` : "";
  const line = `${head}${place}${figures.length ? `: ${figures.join(", ")}` : ""}.`;
  return left.length ? `${line} ${capitalize(left.join(", "))}.` : line;
}

/** The health a side lost, where the seat saw it before and after. */
function loss(side: CombatSide): number | null {
  return side.before === null || side.after === null ? null : side.before - side.after;
}

/** What is left of a side: destroyed, or its health, if the seat can see it. */
function standing(side: CombatSide, name: string): string | null {
  if (side.isDestroyed) return `${name} destroyed`;
  return side.after === null ? null : `${name} at ${side.after} HP`;
}

function capitalize(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Verbs said of an army rather than of a unit: a unit beside one is what the
 * army made, not what acted.
 */
const ARMY_VERBS = new Set([
  "Built",
  "Deleted",
  "Ended turn",
  "Ran out of time",
  "Resigned",
  "Tagged",
  "Used",
]);

/** A verb as a sentence says it, where that is not the log's word. */
const SENTENCE_VERBS: Record<string, string> = {
  "Ended turn": "ended the turn",
};

/**
 * An action as its log line says it, as a sentence: the unit first, then
 * what it did, to what, and where. `actor` names the army that took it, for
 * an action that was not the viewer's own.
 *
 * `Recon moved to 7, 15` · `Misty: Infantry captured Base at 10, 1` ·
 * `Misty built Tank at 3, 1` · `Ended the turn` · `Misty: Your APC was hit at 14, 11`
 */
export function summaryWords(summary: ActionSummary, actor: string | null = null): string {
  const object = summary.object ? ` ${summary.object}` : "";
  const place = summary.tile
    ? ` ${summary.verb === "Moved" ? "to" : "at"} ${tileWords(summary.tile)}`
    : "";
  const verb = SENTENCE_VERBS[summary.verb] ?? summary.verb.toLowerCase();
  if (summary.subject) {
    const clause = `${capitalize(summary.subject)} was ${verb}${place}`;
    return actor === null ? clause : `${actor}: ${clause}`;
  }
  if (ARMY_VERBS.has(summary.verb)) {
    const made = summary.unit ? ` ${unitName(summary.unit)}` : "";
    const predicate = `${verb}${made}${object}${place}`;
    return actor === null ? capitalize(predicate) : `${actor} ${predicate}`;
  }
  // A unit the seat could not see is not named; an archive names none, and
  // its line is the log's own words.
  const subject = summary.unit ? unitName(summary.unit) : actor === null ? null : "A unit";
  if (subject === null) return `${summary.verb}${object}${place}`;
  const clause = `${subject} ${verb}${object}${place}`;
  return actor === null ? clause : `${actor}: ${clause}`;
}

/**
 * An action as a log row shows it beside the unit's sprite: `Attacked your
 * Infantry`; beside the army's badge, where the seat did not see what fired,
 * `Hit your APC`.
 */
export function rowWords(summary: ActionSummary): string {
  if (summary.subject) return `${summary.verb} ${summary.subject}`;
  return summary.object ? `${summary.verb} ${summary.object}` : summary.verb;
}
