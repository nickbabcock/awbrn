import type { RefusalReason, UnitKind } from "#/wasm/awbrn_wasm.js";
import { getFactionByCode } from "#/factions.ts";
import { unitName } from "#/matches/unit_rules.ts";
import type { ActionSummary } from "#/matches/components/turn_log.ts";
import {
  othersUnitName,
  type CombatSide,
  type SeenOutcome,
} from "#/matches/components/transition_summary.ts";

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

/** The live match come back to from a review, and whose turn it is there. */
export function backToLiveWords(
  turn: { day: number; name: string; isViewer: boolean } | null,
): string {
  return turn === null ? "Back to live." : `Back to live. ${turnWords(turn)}`;
}

/** The turn passed from `from` to `to`; the viewer's own turn ending is said as such. */
export function turnPassedWords(
  from: { name: string; isViewer: boolean } | null,
  to: { day: number; name: string; isViewer: boolean },
): string {
  const now = turnWords(to);
  if (from === null) return now;
  const ended = `Ended the turn. ${now}`;
  return from.isViewer ? ended : `${from.name}: ${ended}`;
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

/** Whether an action with this log verb passes the turn to the next army. */
export function passesTurn(verb: string): boolean {
  return verb === "Ended turn" || verb === "Ran out of time";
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
  /**
   * Who took the action reaching this moment, or null for the seat's own,
   * said bare as it was when it was taken.
   */
  actor: string | null;
  /** Whose turn began on the way here, or null when the turn is the same. */
  turnHolder: { name: string; isViewer: boolean } | null;
  /** Whether the day is news: after a jump, rather than a step. */
  isDaySaid: boolean;
  /** Whether to say `k of n`, which a focused scrubber says itself. */
  isPositionSaid: boolean;
}): string {
  const parts: string[] = [];
  if (moment.index === 0) parts.push("The start.");
  // Said as it was when it was taken, whichever way the step went: another
  // army's action with its name before it, the seat's own bare.
  else if (moment.summary) parts.push(`${summaryWords(moment.summary, moment.actor)}.`);
  else if (moment.actor) parts.push(`${moment.actor} acted.`);
  if (moment.turnHolder !== null) {
    // The turn says its day, so the day is not said twice.
    parts.push(turnWords({ day: moment.day, ...moment.turnHolder }));
  } else if (moment.isDaySaid) {
    parts.push(`Day ${moment.day}.`);
  }
  if (moment.isPositionSaid) parts.push(`${moment.index} of ${moment.total}.`);
  return parts.join(" ");
}

/**
 * The tile under the keyboard's cursor, and the unit on it, named by its army:
 * a line that describes the board (see `othersUnitName` for the naming rule).
 */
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
 * Who a unit picked up or read is named as, by what the board says of it and
 * the viewer's seat: none for a unit in hand, which is selected; "Your" for
 * one of the seat's own that is only read, as off their turn or once it has
 * moved; and its army for any other. Whose a unit is goes by its seat, not
 * its colors, which a player may give any army. `yourSeat` is null for a
 * watcher, and for one account in several seats, where "your" would tell
 * none of them apart.
 */
export function readerName(
  unit: { factionCode: string; commanded: boolean; playerId?: number },
  yourSeat: number | null,
): string | null {
  if (unit.commanded) return null;
  if (yourSeat !== null && unit.playerId === yourSeat) return "Your";
  return getFactionByCode(unit.factionCode)?.displayName ?? null;
}

/**
 * A unit the keyboard picked up, or read: what it is, and the reach the board
 * now draws for it, as the tile window reads it. One in hand is selected; one
 * only read lights the same reach, and is named by its `owner` rather than
 * said to be selected.
 *
 * `Recon selected: move 8, range 1.` · `Artillery selected: move 5, range 2 to 3.` ·
 * `APC selected: move 6.` · `Blue Moon Infantry: move 3, range 1.` ·
 * `Your Tank: already moved, range 1.`
 */
export function selectionWords(
  unit: {
    unit: UnitKind;
    movement: number;
    moved: boolean;
    rangeMinimum: number | undefined;
    rangeMaximum: number | undefined;
    commanded: boolean;
  },
  owner: string | null = null,
): string {
  const { rangeMinimum: low, rangeMaximum: high } = unit;
  const range =
    low === undefined || high === undefined
      ? null
      : low === high
        ? `range ${high}`
        : `range ${low} to ${high}`;
  const reach = [unit.moved ? "already moved" : `move ${unit.movement}`, range].filter(
    (part) => part !== null,
  );
  const said = reach.join(", ");
  const name = unitName(unit.unit);
  if (unit.commanded) return `${name} selected: ${said}.`;
  return `${owner === null ? name : `${owner} ${name}`}: ${said}.`;
}

/**
 * What a step back put away: the orders, and then the unit, named as its
 * pick-up named it. Said only for a step back, which is otherwise silent;
 * an action that closes the orders says itself.
 *
 * `Orders closed.` · `Recon let go.` · `Blue Moon Infantry let go.` ·
 * `Orders closed. Recon let go.`
 */
export function letGoWords(
  ordersClosed: boolean,
  unit: { unit: UnitKind; army: string | null } | null,
): string {
  const parts: string[] = [];
  if (ordersClosed) parts.push("Orders closed.");
  if (unit !== null) {
    const name = unitName(unit.unit);
    parts.push(`${unit.army === null ? name : `${unit.army} ${name}`} let go.`);
  }
  return parts.join(" ");
}

/**
 * A tile a finger took aim at: the tile, and what fires on it. A finger has
 * no hover, so the tap that aims is the one the forecast answers, and a
 * second tap on the target fires.
 *
 * `16, 14: Plain. Blue Moon MD Tank, 10 HP. Tap again to fire.`
 */
export function touchAimWords(tile: string): string {
  return `${tile} Tap again to fire.`;
}

/**
 * Whether the board says this action itself, as its moment: a power going up
 * on a board that plays it as it lands. A board held behind a review plays
 * nothing, and is put back whole when the review ends, so the line is the
 * only word of it then.
 */
export function isSaidByBoard(summary: ActionSummary, isBoardPlaying: boolean): boolean {
  return isBoardPlaying && summary.verb === "Used" && summary.unit === null;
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
 * The seat's own unit is the bare subject of what it did, and a target of
 * the same kind is told apart by its player. The figures are always the
 * seat's unit's: what it dealt and took, or, when it was the one fired on,
 * what it took and dealt back.
 *
 * `Tank attacked Infantry at 14, 12: dealt 6, took 1. Infantry at 4 HP, your Tank at 9 HP.`
 * `Recon attacked Misty's Recon at 5, 10: dealt 3. Misty's Recon at 7 HP.`
 * `Recon attacked your Infantry at 8, 7. Yours took 5. Your Infantry at 5 HP.`
 *
 * To somebody watching, who holds no unit, the target is named by its
 * player, the attacker being the one the line is said of:
 * `Infantry attacked Misty's Mech at 9, 8: dealt 4.`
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
  const isSame = shooter === target;
  const isSeats = attacker.isOwn || defender.isOwn;
  const names = isSeats
    ? seatNames(attacker, defender, shooter, target, isSame)
    : othersNames(attacker, defender, shooter, target, isSame);
  const dealt = loss(defender);
  const taken = loss(attacker);
  // A reply that cost nothing is not counted; a shot that did no harm says
  // so, before what the reply took, if anything.
  const reply = taken === null || taken === 0 ? null : taken;
  const figures =
    defender.isOwn && !attacker.isOwn ? fromTarget(dealt, reply) : fromShooter(dealt, reply);
  const left = [
    standing(defender, names.targetName),
    // The attacker's health is news only where the reply hurt it.
    taken === 0 || (taken === null && !attacker.isDestroyed && (attacker.after ?? 10) >= 10)
      ? null
      : standing(attacker, names.shooterName),
  ].filter((part) => part !== null);
  const place = outcome.tile ? ` at ${tileWords(outcome.tile)}` : "";
  const line = `${names.subject} attacked ${names.head}${place}${figures}.`;
  return left.length ? `${line} ${capitalize(left.join(", "))}.` : line;
}

/** The figures from what fired: `: dealt 6, took 1`. */
function fromShooter(dealt: number | null, reply: number | null): string {
  const parts = [
    dealt === null ? null : dealt === 0 ? "no damage" : `dealt ${dealt}`,
    reply === null ? null : `took ${reply}`,
  ].filter((part) => part !== null);
  return parts.length ? `: ${parts.join(", ")}` : "";
}

/** The figures from the seat's unit that was fired on: `. Yours took 3 and dealt 1`. */
function fromTarget(dealt: number | null, reply: number | null): string {
  const parts = [
    dealt === null ? null : dealt === 0 ? "took no damage" : `took ${dealt}`,
    reply === null ? null : `dealt ${reply}`,
  ].filter((part) => part !== null);
  return parts.length ? `. Yours ${parts.join(" and ")}` : "";
}

interface AttackNames {
  /** What fired, as the sentence's subject. */
  subject: string;
  /** What was fired on, as the sentence names it. */
  head: string;
  /** Each side as what is left of it is said. */
  targetName: string;
  shooterName: string;
}

/**
 * The names in an attack the seat had a unit in. Its own is bare where it
 * acted and `your` where it was acted on; the other side is named by its
 * player only where it is the same kind, or as the enemy's where its player
 * is unknown.
 */
function seatNames(
  attacker: CombatSide,
  defender: CombatSide,
  shooter: string | null,
  target: string,
  isSame: boolean,
): AttackNames {
  const targetName = defender.isOwn
    ? `your ${target}`
    : isSame
      ? othersUnitName(target, defender.ownerName, "seat")
      : target;
  return {
    subject: shooter ?? "A unit",
    head: targetName,
    targetName,
    shooterName: attacker.isOwn
      ? `your ${shooter ?? "unit"}`
      : shooter === null
        ? "the attacker"
        : isSame
          ? othersUnitName(shooter, attacker.ownerName, "seat")
          : shooter,
  };
}

/**
 * The names in an attack between others. The line says whose the attacker
 * is ahead of it, so the attacker is its bare subject; the target is named
 * by its player where known, and so is what is left of an attacker of the
 * same kind. Two alike that no player names are told apart by the part each
 * played.
 */
function othersNames(
  attacker: CombatSide,
  defender: CombatSide,
  shooter: string | null,
  target: string,
  isSame: boolean,
): AttackNames {
  const targetName = othersUnitName(target, defender.ownerName, "watcher");
  const isAlike = isSame && defender.ownerName === undefined;
  // What is left of an attacker beside a target of its kind says whose it is.
  const shooterName =
    shooter === null || isAlike
      ? "the attacker"
      : isSame
        ? othersUnitName(shooter, attacker.ownerName, "watcher")
        : shooter;
  return {
    subject: shooter ?? "A unit",
    head: targetName,
    targetName: isAlike ? "the target" : targetName,
    shooterName,
  };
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
  Stopped: "was stopped",
};

/**
 * What stopped a unit short, said after the tile it was stopped on. The
 * engine does not say what stopped it, which the seat may not see.
 */
const STOPPED_BY = "by a hidden unit";

/**
 * An action as its log line says it, as a sentence: the unit first, then
 * what it did, to what, and where. `actor` names the army that took it, for
 * an action that was not the viewer's own, ahead of the line as the viewer
 * would hear it of their own: one form for every action of another's.
 *
 * `Recon moved to 7, 15` · `Built Tank at 3, 1` · `Misty: Infantry captured
 * Base at 10, 1` · `Misty: Built Tank at 3, 1` · `Misty: Ended the turn` ·
 * `Misty: Your APC was hit at 14, 11` · `Tank was stopped at 6, 10 by a
 * hidden unit`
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
    const predicate = capitalize(`${verb}${made}${object}${place}`);
    return actor === null ? predicate : `${actor}: ${predicate}`;
  }
  // A unit the seat could not see is not named; an archive names none, and
  // its line is the log's own words.
  const subject = summary.unit ? unitName(summary.unit) : actor === null ? null : "A unit";
  const by = summary.verb === "Stopped" ? ` ${STOPPED_BY}` : "";
  if (subject === null) return `${summary.verb}${object}${place}${by}`;
  const clause = `${subject} ${verb}${object}${place}${by}`;
  return actor === null ? clause : `${actor}: ${clause}`;
}

/**
 * An action as a log row shows it beside the unit's sprite: `Attacked your
 * Infantry`; beside the army's badge, where the seat did not see what fired,
 * `Hit your APC`.
 */
export function rowWords(summary: ActionSummary): string {
  if (summary.subject) return `${summary.verb} ${summary.subject}`;
  if (summary.verb === "Stopped") return `Stopped ${STOPPED_BY}`;
  return summary.object ? `${summary.verb} ${summary.object}` : summary.verb;
}
