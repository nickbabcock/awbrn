import type { PlayerId, Terrain, UnitKind } from "#/wasm/awbrn_wasm.js";
import type { Viewer } from "./components/transition_summary.ts";

/**
 * One action in a game's log, as data: what kind of action it was, the unit
 * that took it, what it was done to, and the tile it happened on.
 *
 * A line holds no words, and no choice of them. The host that says a seat's
 * log lines knows no player's name and decides nothing about how the page
 * reads, so it sends the facts, and the page alone makes the words
 * (`lineWords` in `board_announcements.ts`), for the viewer it is said to.
 * Everything that reads a line for what it means (whether it ends a turn,
 * whether the board says it, whether it is said of the army or of a unit)
 * reads its `kind`, never its words.
 *
 * Lines cross the socket typed, as every frame does: the build-id handshake
 * keeps a page and a host from different builds apart, so a line the host
 * sends is one this build makes.
 */

/** A tile a line names, or null where it names none. */
type LineTile = { x: number; y: number } | null;

/**
 * A unit a line names as what an action was done to, as facts the page
 * words: whether it is the viewer's own, its kind where the viewer saw it,
 * and its player where the viewer knows whose it is. Whether that player is
 * named, and how, is the page's (`lineWords`).
 */
export interface UnitRef {
  isOwn: boolean;
  /** Its kind, or null where the viewer did not see it. */
  unit: UnitKind | null;
  /** Its player, or null where the viewer cannot tell whose it is. */
  owner: PlayerId | null;
}

/** A line of an action said of the unit that took it, with nothing more to say. */
type UnitAction<Kind extends string> = {
  kind: Kind;
  /** The unit that took the action, where the viewer could tell its kind. */
  unit: UnitKind | null;
  tile: LineTile;
};

/** A line of an action the army took as a whole, which no tile or unit names. */
type ArmyAction<Kind extends string> = { kind: Kind };

export type LogLine =
  | UnitAction<"moved" | "waited">
  /** Stopped short on its path by a hidden unit. */
  | UnitAction<"stopped">
  | {
      kind: "attacked";
      unit: UnitKind | null;
      /** What the exchange left: the target hurt, the target destroyed, or the attacker lost. */
      result: "damaged" | "destroyed" | "lost";
      /** What was fired on, or null where the line does not say. */
      target: UnitRef | null;
      tile: LineTile;
    }
  /** Fire the viewer did not see fired, on what it was shown hit. */
  | { kind: "struck"; victim: UnitRef; isDestroyed: boolean; tile: LineTile }
  /** A shot at a pipe seam, which has no unit to fight back. */
  | { kind: "struckSeam"; unit: UnitKind | null; isBroken: boolean; tile: LineTile }
  | {
      kind: "captured";
      stage: "began" | "kept" | "done";
      unit: UnitKind | null;
      /** The property, or null where the line does not say which. */
      property: Terrain | null;
      tile: LineTile;
    }
  | UnitAction<"launched">
  | { kind: "joined"; unit: UnitKind | null; into: UnitKind | null; tile: LineTile }
  | UnitAction<"exploded" | "dived" | "hid" | "surfaced" | "unhid">
  | {
      kind: "loaded";
      unit: UnitKind | null;
      /** The transport, or null where the viewer cannot tell which. */
      into: UnitKind | null;
      tile: LineTile;
    }
  | {
      kind: "unloaded";
      /** The transport that put the cargo down. */
      unit: UnitKind | null;
      cargo: UnitKind | null;
      tile: LineTile;
    }
  | UnitAction<"resupplied">
  | { kind: "repaired"; unit: UnitKind | null; target: UnitKind | null; tile: LineTile }
  /** An enemy coming into the viewer's sight, and going out of it. */
  | UnitAction<"appeared" | "vanished">
  /** A unit the army built. */
  | UnitAction<"built">
  /** A unit the army deleted, by its kind where the viewer knew it. */
  | { kind: "deleted"; target: UnitKind | null; tile: LineTile }
  | {
      kind: "usedPower";
      /** The power's own name, where an archive records it. */
      name: string | null;
      level: "cop" | "scop" | null;
    }
  | ArmyAction<"endedTurn" | "timedOut" | "resigned">
  /** An archive's tag, which a live match never sends. */
  | ArmyAction<"tagged">
  /**
   * An AWBW archive's action of a kind no line above is, by the archive's own
   * name for it. A live match never sends one.
   */
  | { kind: "awbwAction"; action: string; unit: UnitKind | null; tile: LineTile };

export type LogLineKind = LogLine["kind"];

/** The name of the player who owns a unit, or null where the page knows none. */
export type OwnerNames = (owner: PlayerId) => string | null;

/**
 * Who a line is said to, and the names of the players the page knows: all
 * the words of a line hang on beyond the line itself. A seat hears another's
 * unit as the enemy's; somebody watching, by its player.
 */
export interface LineReader {
  viewer: Viewer;
  names: OwnerNames;
  /**
   * Set by the turn log's rows, which stand among their armies and are kept short. What is
   * announced leaves it out, and names the owner between two armies too.
   */
  isTwoArmies?: boolean;
}

/** The unit a line says acted, where it names one. */
export function lineUnit(line: LogLine): UnitKind | null {
  return "unit" in line ? line.unit : null;
}

/** Whether an action passes the turn to the next army. */
export function passesTurn(line: LogLine): boolean {
  return line.kind === "endedTurn" || line.kind === "timedOut";
}
