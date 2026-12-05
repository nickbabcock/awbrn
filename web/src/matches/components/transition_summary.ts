import type { Observation, ObservedEvent, ObservedUnitRef, UnitKind } from "#/wasm/awbrn_wasm.js";
import type { ActionSummary } from "#/matches/components/turn_log.ts";

/** One action as a seat was shown it: the board after it, and what it saw happen. */
export interface SeenAction {
  post: Observation;
  events: readonly ObservedEvent[];
}

/** What a unit's change says the unit did, by the change's reason. */
const UNIT_REASON_VERBS: Record<string, string> = {
  "unit-loaded": "Loads",
  "unit-unloaded": "Unloads",
  "unit-supply": "Supplies",
  "unit-repair": "Repairs",
};

/** What a unit leaving the board says it did, by the reason it left. */
const REMOVAL_VERBS: Record<string, string> = {
  "units-joined": "Joins",
  delete: "Deletes a unit",
  explode: "Explodes",
};

/**
 * The action a seat was shown, as a log line says it: the unit, the verb and
 * the tile, in the words a replay's log uses. Only what the seat saw is read,
 * so an army's move under fog says nothing it did not show. Null when the
 * events do not say what the action was (a turn's end says itself elsewhere).
 */
export function seenActionSummary(action: SeenAction): ActionSummary | null {
  const { events, post } = action;
  // A turn's end carries the next turn's start: its repairs and supplies are
  // the new turn's, not an action of the army that ended it.
  if (events.some((event) => event.type === "public-event" && event.kind === "turn-selected")) {
    return null;
  }
  if (events.some((event) => event.type === "public-event" && event.kind === "power-activated")) {
    return { unit: null, verb: "CO power", tile: null };
  }

  const movedAt = events.findIndex((event) => event.type === "unit-moved");
  const moved = movedAt < 0 ? undefined : events[movedAt];
  const mover =
    moved?.type === "unit-moved"
      ? { kind: moverKind(post, moved, events.slice(movedAt + 1)), to: moved.to }
      : null;
  const hasMoved = moved?.type === "unit-moved" && !samePosition(moved.from, moved.to);
  const at = (kind: UnitKind | null, verb: string, position: readonly [number, number] | null) => ({
    unit: kind,
    verb,
    tile: position === null ? null : { x: position[0], y: position[1] },
  });

  const combat = events.find((event) => event.type === "combat-engaged");
  if (combat) {
    const kind = mover?.kind ?? kindOf(post, combat.attacker);
    return at(
      kind,
      hasMoved ? "Attacks" : "Fires",
      mover?.to ?? refPosition(post, combat.attacker),
    );
  }

  // A capture is on the tile the unit ends on. A unit that walks off a
  // property it was taking resets the count there, which is no capture.
  const capture = events.find(
    (event) =>
      event.type === "tile-changed" &&
      (mover === null ? isTakenByUnitOn(post, event) : samePosition(event.position, mover.to)) &&
      (event.reason === "tile-owner-changed" ||
        (event.reason === "capture-changed" &&
          event.tile.capture_points !== undefined &&
          event.tile.capture_points < FULL_CAPTURE_POINTS)),
  );
  if (capture?.type === "tile-changed") {
    return at(mover?.kind ?? unitAt(post, capture.position), "Captures", capture.position);
  }

  const launch = events.find(
    (event) => event.type === "tile-changed" && event.reason === "silo-changed",
  );
  if (launch?.type === "tile-changed") {
    return at(mover?.kind ?? null, "Launches", mover?.to ?? launch.position);
  }

  // A unit is built where a seat paid for it: under fog an enemy's unit
  // coming into sight is not a build, and its funds are not shown.
  const isPaid = events.some(
    (event) => event.type === "player-changed" && event.reason === "unit-production",
  );
  const appeared = events.find((event) => event.type === "unit-appeared");
  if (moved === undefined && isPaid && appeared?.type === "unit-appeared") {
    return at(appeared.unit.kind, "Built", appeared.position);
  }

  for (const event of events) {
    if (event.type === "unit-removed" && REMOVAL_VERBS[event.reason]) {
      return at(mover?.kind ?? null, REMOVAL_VERBS[event.reason]!, mover?.to ?? null);
    }
    if (event.type === "unit-changed") {
      const verb =
        event.reason === "concealment-changed"
          ? event.state.concealment === "hidden"
            ? "Hides"
            : "Unhides"
          : UNIT_REASON_VERBS[event.reason];
      if (verb) {
        return at(
          mover?.kind ?? event.state.kind,
          verb,
          mover?.to ?? refPosition(post, event.unit),
        );
      }
    }
  }

  if (mover !== null) return at(mover.kind, hasMoved ? "Moves" : "Waits", mover.to);
  return null;
}

/** The points a property stands at while nobody is taking it. */
const FULL_CAPTURE_POINTS = 20;

/**
 * The kind of the unit that moved. A seat's own unit is known by its id, so a
 * unit that boarded a transport is not taken for the transport. An enemy is
 * known only by the unit seen where it stopped, and one that left sight
 * there, into a transport or the fog, is not named for what stands in its
 * place.
 */
function moverKind(
  post: Observation,
  moved: Extract<ObservedEvent, { type: "unit-moved" }>,
  after: readonly ObservedEvent[],
): UnitKind | null {
  if (moved.unit.type === "friendly") return kindOf(post, moved.unit) ?? unitAt(post, moved.to);
  if (
    after.some(
      (event) => event.type === "unit-disappeared" && samePosition(event.position, moved.to),
    )
  )
    return null;
  return unitAt(post, moved.to);
}

function samePosition(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/** The kind of the unit on a tile after the action, if the seat can see one there. */
function unitAt(post: Observation, position: readonly [number, number]): UnitKind | null {
  const unit = post.units.find(
    (candidate) =>
      candidate.location.type === "board" && samePosition(candidate.location.position, position),
  );
  return unit?.kind ?? null;
}

/**
 * Whether the unit the seat sees on a changed tile is the one taking it: a
 * tile that changed hands went to that unit's army. An army that leaves the
 * match lets its properties go to nobody, under whoever stands on them.
 */
function isTakenByUnitOn(
  post: Observation,
  event: Extract<ObservedEvent, { type: "tile-changed" }>,
): boolean {
  const unit = post.units.find(
    (candidate) =>
      candidate.location.type === "board" &&
      samePosition(candidate.location.position, event.position),
  );
  if (unit === undefined) return false;
  return event.reason !== "tile-owner-changed" || event.tile.owner === unit.owner;
}

function kindOf(post: Observation, ref: ObservedUnitRef): UnitKind | null {
  if (ref.type === "enemy") return unitAt(post, ref.position);
  return post.units.find((unit) => sameRef(unit.ref, ref))?.kind ?? null;
}

function refPosition(post: Observation, ref: ObservedUnitRef): [number, number] | null {
  if (ref.type === "enemy") return ref.position;
  const unit = post.units.find((candidate) => sameRef(candidate.ref, ref));
  return unit?.location.type === "board" ? unit.location.position : null;
}

function sameRef(a: ObservedUnitRef, b: ObservedUnitRef): boolean {
  return a.type === "friendly" && b.type === "friendly" && a.unit === b.unit;
}
