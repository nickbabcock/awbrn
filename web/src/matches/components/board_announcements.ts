import type { RefusalReason, UnitKind } from "#/wasm/awbrn_wasm.js";
import type { ReviewSaying } from "#/matches/match_session_machine.ts";
import { getFactionByCode } from "#/factions.ts";
import { unitName } from "#/matches/unit_rules.ts";
import {
  lineUnit,
  type LineReader,
  type LogLine,
  type OwnerNames,
  type UnitRef,
} from "#/matches/log_line.ts";
import { propertyName } from "#/matches/components/turn_log.ts";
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

/**
 * The words for what the session says of a reading: the viewer's own turn
 * come while they read, where they stay; a landing, after the action it
 * played (`action`); or a jump back, naming the turn the match passed to
 * meanwhile unless it is the viewer's, said as it came. `ownSlot` is the
 * viewer's seat, or null where no turn is theirs alone.
 */
export function reviewSayingWords(
  saying: ReviewSaying,
  ownSlot: number | null,
  nameOf: (slot: number) => string | null,
  action: string | null = null,
): string | null {
  if (saying.kind === "turnCame") {
    if (ownSlot === null) return null;
    return `${turnWords({ day: saying.day, name: "", isViewer: true })} Back to live to act.`;
  }
  if (saying.kind === "landed") {
    return action === null ? backToLiveWords(null) : `${action} ${backToLiveWords(null)}`;
  }
  const { turn } = saying;
  const name = turn === null || turn.slot === ownSlot ? null : nameOf(turn.slot);
  if (turn === null || name === null) return backToLiveWords(null);
  return backToLiveWords({ day: turn.day, name, isViewer: false });
}

/** Said once as a reading of the past opens, before the moment it opens on. */
export const REVIEW_OPENING = "Reviewing. Orders are off until you're back to live.";

/** What the board is doing while it is read, said after its name, with its keys. */
export const REVIEW_BOARD_HINT = "Reviewing an earlier moment. Press ? for its keys.";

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
 * What is said as the turn settles on `now`, the turn said last being
 * `previous`: a turn passing within the match, unless the viewer is reading
 * the past (`isQuiet`), where it is the session's to say.
 */
export function turnChangeWords(
  previous: { key: string; scope: string; name: string; isViewer: boolean } | null,
  now: { key: string; scope: string; day: number; name: string; isViewer: boolean },
  isQuiet: boolean,
): string | null {
  if (previous === null || previous.scope !== now.scope || previous.key === now.key) return null;
  return isQuiet ? null : turnPassedWords(previous, now);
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
  summary: LogLine | null;
  /**
   * Who took the action reaching this moment, or null for the seat's own,
   * said bare as it was when it was taken.
   */
  actor: string | null;
  /** Who the line is said to, and the players it names by their units. */
  reader: LineReader;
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
  else if (moment.summary) {
    parts.push(`${summaryWords(moment.summary, moment.actor, moment.reader)}.`);
  } else if (moment.actor) parts.push(`${moment.actor} acted.`);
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
export function isSaidByBoard(line: LogLine, isBoardPlaying: boolean): boolean {
  return isBoardPlaying && line.kind === "usedPower";
}

/**
 * An action in a live match, as it lands: who took it, unless it was the
 * viewer, and what it was, as its log line says it, with what it came to.
 */
export function seenActionWords(
  summary: LogLine,
  actor: string | null,
  outcome: SeenOutcome | null,
  reader: LineReader,
): string {
  const attack =
    outcome?.type === "attack" ? attackWords(outcome, lineUnit(summary), reader.names) : null;
  if (attack !== null) return actor === null ? attack : `${actor}: ${attack}`;
  const line = summaryWords(summary, actor, reader);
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
  /** The kind of unit the action's line says fired, where it says one. */
  lineShooter: UnitKind | null,
  names: OwnerNames,
): string | null {
  const attacker = named(outcome.attacker, names);
  const defender = named(outcome.defender, names);
  // The seat always knows its own unit, if not always what became of it.
  if (defender.kind === null && !defender.isOwn) return null;
  const target = defender.kind === null ? "unit" : unitName(defender.kind);
  // The seat knows which of its units fired; anybody else's is named where
  // it was seen.
  const shooterKind = attacker.kind ?? lineShooter;
  const shooter = shooterKind ? unitName(shooterKind) : null;
  const isSame = shooter === target;
  const isSeats = attacker.isOwn || defender.isOwn;
  const called = isSeats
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
    standing(defender, called.targetName),
    // The attacker's health is news only where the reply hurt it.
    taken === 0 || (taken === null && !attacker.isDestroyed && (attacker.after ?? 10) >= 10)
      ? null
      : standing(attacker, called.shooterName),
  ].filter((part) => part !== null);
  const place = outcome.tile ? ` at ${tileWords(outcome.tile)}` : "";
  const line = `${called.subject} attacked ${called.head}${place}${figures}.`;
  return left.length ? `${line} ${capitalize(left.join(", "))}.` : line;
}

/** One side of a fight, with its player's name where the page knows it. */
interface NamedSide extends CombatSide {
  ownerName?: string;
}

function named(side: CombatSide, names: OwnerNames): NamedSide {
  const ownerName = side.owner === undefined ? null : names(side.owner);
  return ownerName === null ? side : { ...side, ownerName };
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
  attacker: NamedSide,
  defender: NamedSide,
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
  attacker: NamedSide,
  defender: NamedSide,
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
 * What stopped a unit short, said after the tile it was stopped on. The
 * engine does not say what stopped it, which the seat may not see.
 */
const STOPPED_BY = "by a hidden unit";

/**
 * A line's words, as its log row shows them and its sentence says them.
 *
 * - `unit`: the unit that acted, which the row draws and the sentence opens
 *   with; for an army's line, the unit it made.
 * - `verb`: what it did, as the row says it (`Attacked`), and `said`, as a
 *   sentence does (`attacked`).
 * - `object`: what it was done to (`your Infantry`, `City`).
 * - `subject`: for a line said of what an action befell, as where the viewer
 *   did not see what fired, what it befell (`your APC`).
 * - `form`: whom the sentence is said of: the unit, the army, or what the
 *   action befell.
 * - `preposition`: how the tile follows the verb.
 * - `by`: what the sentence ends on, as what stopped a unit short.
 */
export interface LineWords {
  unit: UnitKind | null;
  verb: string;
  said: string;
  object?: string;
  subject?: string;
  tile: { x: number; y: number } | null;
  form: "unit" | "army" | "befell";
  preposition: "to" | "at";
  by?: string;
}

/**
 * The words for a line, made here and nowhere else. The host that says a
 * seat's log sends the line as data; the page decides, for the viewer it is
 * said to, whose another's unit is said to be, and names the players it
 * owns units of as it says it (`reader`).
 */
export function lineWords(line: LogLine, reader: LineReader): LineWords {
  const of = (
    unit: UnitKind | null,
    verb: string,
    tile: { x: number; y: number } | null,
    object?: string,
  ): LineWords => ({
    unit,
    verb,
    said: verb.toLowerCase(),
    ...(object === undefined ? {} : { object }),
    tile,
    form: "unit",
    preposition: "at",
  });
  const army = (verb: string, said: string): LineWords => ({
    ...of(null, verb, null),
    said,
    form: "army",
  });
  const kindName = (kind: UnitKind | null) => (kind === null ? undefined : unitName(kind));
  switch (line.kind) {
    case "moved":
      return { ...of(line.unit, "Moved", line.tile), preposition: "to" };
    case "waited":
      return of(line.unit, "Waited", line.tile);
    case "stopped":
      return { ...of(line.unit, "Stopped", line.tile), said: "was stopped", by: STOPPED_BY };
    case "attacked":
      return of(
        line.unit,
        line.result === "destroyed" ? "Destroyed" : line.result === "lost" ? "Lost to" : "Attacked",
        line.tile,
        line.target === null ? undefined : unitRefWords(line.target, reader, line.unit),
      );
    case "struck": {
      const verb = line.isDestroyed ? "Destroyed" : "Hit";
      return {
        ...of(null, verb, line.tile),
        // What fired was not seen, so there is nothing to tell the victim
        // apart from: it is named by its kind.
        subject: unitRefWords(line.victim, reader, undefined),
        form: "befell",
      };
    }
    case "struckSeam":
      return of(line.unit, line.isBroken ? "Destroyed" : "Attacked", line.tile, "Pipe Seam");
    case "captured":
      return of(
        line.unit,
        line.stage === "done"
          ? "Captured"
          : line.stage === "began"
            ? "Began capturing"
            : "Kept capturing",
        line.tile,
        line.property === null ? undefined : propertyName(line.property),
      );
    case "launched":
      return of(line.unit, "Launched", line.tile, "a missile");
    case "joined":
      return of(line.unit, "Joined", line.tile, kindName(line.into));
    case "exploded":
      return of(line.unit, "Exploded", line.tile);
    case "dived":
      return of(line.unit, "Dived", line.tile);
    case "hid":
      return of(line.unit, "Hid", line.tile);
    case "surfaced":
      return of(line.unit, "Surfaced", line.tile);
    case "unhid":
      return of(line.unit, "Came out of hiding", line.tile);
    case "loaded":
      return of(line.unit, "Loaded into", line.tile, kindName(line.into) ?? "a transport");
    case "unloaded":
      return of(line.unit, "Unloaded", line.tile, kindName(line.cargo));
    case "resupplied":
      return of(line.unit, "Resupplied units", line.tile);
    case "repaired":
      return of(line.unit, "Repaired", line.tile, kindName(line.target));
    case "appeared":
      return of(line.unit, "Came into sight", line.tile);
    case "vanished":
      return of(line.unit, "Went out of sight", line.tile);
    case "built":
      return { ...of(line.unit, "Built", line.tile), form: "army" };
    case "deleted":
      return { ...of(null, "Deleted", line.tile, kindName(line.target) ?? "a unit"), form: "army" };
    case "usedPower":
      return {
        ...of(
          null,
          "Used",
          null,
          line.name ?? (line.level === "scop" ? "a super power" : "a CO power"),
        ),
        form: "army",
      };
    case "endedTurn":
      return army("Ended turn", "ended the turn");
    case "timedOut":
      return army("Ran out of time", "ran out of time");
    case "resigned":
      return army("Resigned", "resigned");
    case "tagged":
      return army("Tagged", "tagged");
    case "awbwAction":
      return of(line.unit, line.action, line.tile);
    default:
      return line satisfies never;
  }
}

/**
 * A unit an action was done to, as a line names it to `reader`: the viewer's
 * own as `your`; another's it did not see as `a unit`; another's by its kind,
 * or, where its player is named, as that player's (`Misty's Tank`, or `enemy
 * Tank` to a seat where the page knows no name).
 *
 * A seat names whose another's unit is only beside one of the same kind as
 * `shooter`, the unit that fired; somebody watching, always. Where nothing
 * fired that the viewer saw (`shooter` undefined), no player is named.
 */
function unitRefWords(
  ref: UnitRef,
  reader: LineReader,
  shooter: UnitKind | null | undefined,
): string {
  if (ref.isOwn) return `your ${ref.unit === null ? "unit" : unitName(ref.unit)}`;
  if (ref.unit === null) return "a unit";
  const isOwnerNamed =
    !reader.isTwoArmies &&
    shooter !== undefined &&
    (reader.viewer === "watcher" || ref.unit === shooter);
  if (!isOwnerNamed) return unitName(ref.unit);
  return othersUnitName(
    unitName(ref.unit),
    ref.owner === null ? null : reader.names(ref.owner),
    reader.viewer,
  );
}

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
export function summaryWords(line: LogLine, actor: string | null, reader: LineReader): string {
  const words = lineWords(line, reader);
  const object = words.object ? ` ${words.object}` : "";
  const place = words.tile ? ` ${words.preposition} ${tileWords(words.tile)}` : "";
  const by = words.by ? ` ${words.by}` : "";
  const prefixed = (clause: string) => (actor === null ? clause : `${actor}: ${clause}`);
  switch (words.form) {
    case "befell":
      return prefixed(`${capitalize(words.subject ?? "a unit")} was ${words.said}${place}`);
    case "army": {
      const made = words.unit ? ` ${unitName(words.unit)}` : "";
      return prefixed(capitalize(`${words.said}${made}${object}${place}`));
    }
    case "unit": {
      // A unit the seat could not see is not named; an archive names none,
      // and its line is the log's own words.
      const subject = words.unit ? unitName(words.unit) : actor === null ? null : "A unit";
      if (subject === null) return `${words.verb}${object}${place}${by}`;
      return prefixed(`${subject} ${words.said}${object}${place}${by}`);
    }
  }
}

/** A run of like actions, as one row says them all: `Capturing`, `Hit Tank`, before how many. */
export function runWords(line: LogLine, reader: LineReader): string {
  if (line.kind === "captured") return "Capturing";
  if (line.kind === "attacked" || line.kind === "struck") return rowWords(line, reader);
  return lineWords(line, reader).verb;
}

/**
 * An action as a log row shows it beside the unit's sprite: `Attacked your
 * Infantry`; beside the army's badge, where the seat did not see what fired,
 * `Hit your APC`.
 */
export function rowWords(line: LogLine, reader: LineReader): string {
  // Short enough to be read whole on an army's side; the row's name says it all.
  if (line.kind === "attacked" && line.result === "lost" && line.unit !== null) {
    return `Lost ${unitName(line.unit)}`;
  }
  if (line.kind === "captured") {
    const verb = line.stage === "done" ? "Took" : "Capturing";
    return line.property === null ? verb : `${verb} ${propertyName(line.property)}`;
  }
  if (line.kind === "appeared") return "Appeared";
  if (line.kind === "vanished") return "Vanished";
  const words = lineWords(line, reader);
  // The unit that did it is drawn beside it, so only another's is told apart.
  const target = (words.subject ?? words.object)?.replace(/^your /, "");
  const verb = words.verb === "Attacked" ? "Hit" : words.verb;
  // An archive's power may be named as nothing at all, which is left out.
  return [verb, target, words.by].filter((part) => part).join(" ");
}
