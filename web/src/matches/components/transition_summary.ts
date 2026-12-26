import type {
  Observation,
  ObservedEvent,
  ObservedUnit,
  ObservedUnitRef,
  PlayerId,
  PlayerStatus,
  Terrain,
  UnitKind,
} from "#/wasm/awbrn_wasm.js";
import { getCoAbilities } from "#/co_abilities.ts";
import type { LogLine, UnitRef } from "#/matches/log_line.ts";

/**
 * Who a line is said to. A seat calls its own units "your". Somebody watching
 * holds none, though the board they are shown is addressed to a seat, so the
 * page tells them whose each unit in a fight is by its player's name instead:
 * a seat, too, of another's unit beside one of its own of the same kind.
 *
 * Nothing here names a player. A line names the owner of a unit it would name
 * by its player, and the page names them as it says the line.
 */
export type Viewer = "seat" | "watcher";

/** The power the army on turn has just used, by the name its commander gives it. */
function powerLine(post: Observation): LogLine {
  const army = post.players.find((player) => player.id === post.turn.active_player);
  if (!army || army.power_state.type === "none") {
    return { kind: "usedPower", name: null, level: null };
  }
  const { type: level, commander_slot: slot } = army.power_state;
  const abilities = getCoAbilities(army.commanders[slot]?.id ?? "");
  const power = level === "scop" ? abilities?.superPower : abilities?.power;
  return { kind: "usedPower", name: power?.name ?? null, level };
}

/** One action as a seat was shown it: the board after it, and what it saw happen. */
export interface SeenAction {
  post: Observation;
  events: readonly ObservedEvent[];
}

/**
 * The action a seat was shown, as its log line: the unit, what it did, to
 * what, and the tile. Only what the seat saw is read, so an army's move under
 * fog says nothing it did not show. `pre` is the board the seat was shown
 * before the action, which names a unit the action took off the board;
 * without it such a unit goes unnamed. Null when the events do not say what
 * the action was (a turn's end says itself elsewhere).
 */
export function seenLogLine(
  action: SeenAction,
  pre: Observation | null = null,
  viewer: Viewer = "seat",
): LogLine | null {
  const { events, post } = action;
  // A seat that leaves on its own turn passes it on, so this is asked first.
  const departure = departureLine(action, pre);
  if (departure !== null) return departure;
  // A turn's end carries the next turn's start: its repairs and supplies are
  // the new turn's, not an action of the army that ended it.
  if (events.some((event) => event.type === "public-event" && event.kind === "turn-selected")) {
    return null;
  }
  if (events.some((event) => event.type === "public-event" && event.kind === "power-activated")) {
    return powerLine(post);
  }

  const movedAt = events.findIndex((event) => event.type === "unit-moved");
  const moved = movedAt < 0 ? undefined : events[movedAt];
  const mover =
    moved?.type === "unit-moved"
      ? { kind: moverKind(post, moved, events.slice(movedAt + 1)), from: moved.from, to: moved.to }
      : null;
  const hasMoved = mover !== null && !samePosition(mover.from, mover.to);
  const tileAt = (position: readonly [number, number] | null) =>
    position === null ? null : { x: position[0], y: position[1] };

  // A unit hidden on its path stopped it short: whatever it was sent to do,
  // it stood where it was stopped, and did nothing else.
  if (mover !== null && events.some((event) => event.type === "movement-stopped")) {
    return { kind: "stopped", unit: mover.kind, tile: tileAt(mover.to) };
  }

  const outcome = seenActionOutcome(action, pre, viewer);
  if (outcome?.type === "attack") {
    const { attacker, defender } = outcome;
    const shooter = attacker.kind ?? mover?.kind ?? null;
    return {
      kind: "attacked",
      unit: shooter,
      result: defender.isDestroyed ? "destroyed" : attacker.isDestroyed ? "lost" : "damaged",
      target: sideRef(defender),
      tile: outcome.tile,
    };
  }
  // Fire from a unit the seat cannot see lands on one of its own, which is
  // all it is shown: what was hit, and what is left of it.
  if (outcome?.type === "hit") {
    return {
      kind: "struck",
      victim: sideRef(outcome.unit),
      isDestroyed: outcome.unit.isDestroyed,
      tile: outcome.tile,
    };
  }

  // A pipe seam has no unit to fight back: the shot only wears the seam down.
  const seam = events.find(isSeamStruck);
  if (seam?.type === "tile-changed") {
    // A shooter that fired where it stood did not move: the order it spent
    // names it.
    const fired = events.find(
      (event) => event.type === "unit-changed" && event.reason === "attack",
    );
    return {
      kind: "struckSeam",
      unit: mover?.kind ?? (fired?.type === "unit-changed" ? fired.state.kind : null),
      isBroken: seam.tile.terrain !== "pipe-seam" || seam.tile.destructible_hp === 0,
      tile: tileAt(seam.position),
    };
  }

  if (outcome?.type === "capture") {
    const position = [outcome.tile.x, outcome.tile.y] as const;
    return {
      kind: "captured",
      stage: outcome.left === null ? "done" : outcome.isFirst ? "began" : "kept",
      unit: mover?.kind ?? unitAt(post, position),
      property: outcome.terrain,
      tile: outcome.tile,
    };
  }

  const launch = events.find(
    (event) => event.type === "tile-changed" && event.reason === "silo-changed",
  );
  if (launch?.type === "tile-changed") {
    const strike = events.find((event) => event.type === "area-strike-resolved");
    return {
      kind: "launched",
      unit: mover?.kind ?? null,
      tile: tileAt(
        strike?.type === "area-strike-resolved" ? strike.center : (mover?.to ?? launch.position),
      ),
    };
  }

  // A unit is built where a seat paid for it: under fog an enemy's unit
  // coming into sight is not a build, and its funds are not shown.
  const isPaid = events.some(
    (event) => event.type === "player-changed" && event.reason === "unit-production",
  );
  const appeared = events.find((event) => event.type === "unit-appeared");
  if (moved === undefined && isPaid && appeared?.type === "unit-appeared") {
    return { kind: "built", unit: appeared.unit.kind, tile: tileAt(appeared.position) };
  }

  for (const event of events) {
    if (event.type === "unit-removed") {
      const gone = (pre && unitOf(pre, event.unit, null)) ?? undefined;
      const kind = mover?.kind ?? gone?.kind ?? null;
      const place = mover?.to ?? (gone ? boardPosition(gone) : null);
      if (event.reason === "units-joined") {
        const joined = events.find(
          (other) => other.type === "unit-changed" && other.reason === "units-joined",
        );
        return joined?.type === "unit-changed"
          ? {
              kind: "joined",
              unit: kind,
              into: joined.state.kind,
              tile: tileAt(refPosition(post, joined.unit) ?? place),
            }
          : { kind: "joined", unit: kind, into: null, tile: tileAt(place) };
      }
      if (event.reason === "explode") return { kind: "exploded", unit: kind, tile: tileAt(place) };
      if (event.reason === "delete") {
        return { kind: "deleted", target: gone?.kind ?? null, tile: tileAt(place) };
      }
    }
    if (event.type === "unit-changed") {
      const kind = mover?.kind ?? event.state.kind;
      const place = tileAt(mover?.to ?? refPosition(post, event.unit));
      switch (event.reason) {
        case "concealment-changed": {
          const isSub = event.state.kind === "sub";
          const isHidden = event.state.concealment === "hidden";
          return {
            kind: isHidden ? (isSub ? "dived" : "hid") : isSub ? "surfaced" : "unhid",
            unit: kind,
            tile: place,
          };
        }
        case "unit-loaded": {
          const transport = mover ? unitAt(post, mover.to) : null;
          return { kind: "loaded", unit: kind, into: transport, tile: place };
        }
        case "unit-unloaded": {
          const landed = event.state.location;
          // The transport, not the cargo, did the unloading. Put down on its
          // own, with no move before it, the transport is known from where
          // the cargo rode on the board before; without that board it is not
          // named at all.
          return {
            kind: "unloaded",
            unit: mover?.kind ?? (pre ? carrierKind(pre, post, event.unit) : null),
            cargo: event.state.kind,
            tile: landed.type === "board" ? tileAt(landed.position) : place,
          };
        }
        case "unit-supply":
          return { kind: "resupplied", unit: kind, tile: place };
        case "unit-repair":
          return {
            kind: "repaired",
            unit: kind,
            target: event.state.kind,
            tile: tileAt(refPosition(post, event.unit)) ?? place,
          };
      }
    }
  }

  if (mover !== null) {
    // An enemy's cargo is not shown aboard: it comes into sight beside the
    // transport that put it down.
    const transport = unitOn(post, mover.to);
    const cargo = events.find(
      (event) =>
        event.type === "unit-appeared" &&
        transport !== undefined &&
        event.unit.owner === transport.owner &&
        isBeside(event.position, mover.to),
    );
    if (cargo?.type === "unit-appeared") {
      return {
        kind: "unloaded",
        unit: mover.kind,
        cargo: cargo.unit.kind,
        tile: tileAt(cargo.position),
      };
    }
    return { kind: hasMoved ? "moved" : "waited", unit: mover.kind, tile: tileAt(mover.to) };
  }

  // A transport that came into sight and put its cargo down in the same
  // order is seen doing both. One that unloaded out of sight shows only its
  // cargo, which is said as coming into sight.
  const unloadedInSight = transportUnloadingInSight(events);
  if (unloadedInSight !== null) {
    const { transport, cargo } = unloadedInSight;
    return {
      kind: "unloaded",
      unit: transport.unit.kind,
      cargo: cargo.unit.kind,
      tile: tileAt(cargo.position),
    };
  }

  // An enemy that comes into sight beside its own transport, where it could
  // have come from nowhere else, was put down by it: an unload sent on its
  // own, the transport staying where it stood.
  if (appeared?.type === "unit-appeared" && appeared.unit.ref.type === "enemy") {
    const transport = unloadedBesideInSight(post, appeared.unit, appeared.position);
    if (transport !== null) {
      return {
        kind: "unloaded",
        unit: transport,
        cargo: appeared.unit.kind,
        tile: tileAt(appeared.position),
      };
    }
  }

  // Under fog, an enemy moving between the fog and the seat's sight is seen
  // only arriving, or only leaving, and is said as that alone.
  if (appeared?.type === "unit-appeared" && appeared.unit.ref.type === "enemy") {
    return { kind: "appeared", unit: appeared.unit.kind, tile: tileAt(appeared.position) };
  }
  const left = events.find((event) => event.type === "unit-disappeared");
  if (left?.type === "unit-disappeared" && left.unit.type === "enemy") {
    const gone = pre ? unitOn(pre, left.position) : undefined;
    // A unit that had nowhere out of sight to go has boarded a transport in
    // reach. Without fog, one that leaves the board alive has always boarded
    // one, if not one the seat can name. A Sub or a Stealth may instead have
    // hidden, which takes it out of sight with or without fog, so it, or a
    // unit the board before does not show, is only said to have gone.
    const mayHide = gone?.kind === "sub" || gone?.kind === "stealth";
    const inSight = gone && !mayHide ? boardedInSight(post, gone, left.position) : null;
    const boarded =
      inSight ??
      (post.settings?.fog === false && gone !== undefined && !mayHide
        ? { into: null, at: null }
        : null);
    return boarded === null
      ? { kind: "vanished", unit: gone?.kind ?? null, tile: tileAt(left.position) }
      : { kind: "loaded", unit: gone?.kind ?? null, into: boarded.into, tile: tileAt(boarded.at) };
  }
  return null;
}

/**
 * The line of a seat that left the match by resigning or running out of time,
 * or null when none did. A seat routed or captured out leaves by the action
 * that took it, which says itself. Without the board before, a seat is known
 * to have left now only where no other had.
 */
function departureLine({ events, post }: SeenAction, pre: Observation | null): LogLine | null {
  const isReported = events.some(
    (event) => event.type === "public-event" && event.kind === "player-status-changed",
  );
  if (!isReported) return null;
  const hasLeft = (status: PlayerStatus) => status === "resigned" || status === "timed-out";
  const left = post.players.filter(({ id, status }) => {
    const before = pre?.players.find((player) => player.id === id);
    return hasLeft(status) && !(before !== undefined && hasLeft(before.status));
  });
  const [player] = left;
  if (player === undefined || (pre === null && left.length > 1)) return null;
  return { kind: player.status === "resigned" ? "resigned" : "timedOut" };
}

/**
 * A unit on one side of a fight, as the facts the viewer was shown of it:
 * whether it is theirs, its kind where they saw it, and its player where they
 * saw whose it is. The page decides how to name it (`lineWords`).
 */
function sideRef(side: CombatSide): UnitRef {
  if (side.isOwn) return { isOwn: true, unit: side.kind, owner: null };
  // A unit the viewer did not see is no one's they could tell.
  if (side.kind === null) return { isOwn: false, unit: null, owner: null };
  return { isOwn: false, unit: side.kind, owner: side.owner ?? null };
}

/**
 * A unit not the viewer's own, named by whose it is: `Misty's Tank`. One whose
 * player is not known is the enemy's to a seat, and bare to somebody watching.
 *
 * The naming rule, for every line the board says or shows: a line that
 * describes the board, as a tile, a unit read or picked up, names a unit by
 * its army (`Blue Moon Tank`), as the board's colors show it. A line that
 * tells an action names another's unit by its player (`Misty's Tank`), as the
 * line's own prefix names whoever acted (`Misty: …`), and the viewer's own as
 * `your`. The two are never mixed in one line.
 */
export function othersUnitName(
  kind: string,
  ownerName: string | null | undefined,
  viewer: Viewer,
): string {
  if (ownerName) return `${ownerName}'s ${kind}`;
  return viewer === "seat" ? `enemy ${kind}` : kind;
}

/**
 * The transport an enemy that left a tile in sight boarded, where it can only
 * have done that: no tile it could have walked to is out of sight, and a
 * transport of its army that carries its kind stands in its reach. The
 * transport's kind, if one kind alone could have taken it, or null, and its
 * tile where it is the only one; null where it may have gone into the fog.
 */
function boardedInSight(
  post: Observation,
  unit: ObservedUnit,
  from: readonly [number, number],
): { into: UnitKind | null; at: [number, number] | null } | null {
  const reached = reachInSight(post, unit.kind, unit.owner, from);
  if (reached === null) return null;
  const transports = post.units.filter((candidate) => {
    const at = boardPosition(candidate);
    return (
      at !== null &&
      candidate.owner === unit.owner &&
      (CARRIES[candidate.kind]?.includes(unit.kind) ?? false) &&
      reached.has(tileKey(at))
    );
  });
  if (transports.length === 0) return null;
  // Placed on the transport, where the seat's own line places its loads, when
  // only one could have taken it.
  const kinds = new Set(transports.map((transport) => transport.kind));
  return {
    into: kinds.size === 1 ? transports[0]!.kind : null,
    at: transports.length === 1 ? boardPosition(transports[0]!) : null,
  };
}

/**
 * The transport an enemy that came into sight was put down by, where it can
 * only have come from one: it stands beside a transport of its army that
 * carries it, not on a factory it could have been built on, and no tile it
 * could have walked from is out of sight.
 */
function unloadedBesideInSight(
  post: Observation,
  unit: ObservedUnit,
  at: readonly [number, number],
): UnitKind | null {
  const transports = post.units.filter((candidate) => {
    const from = boardPosition(candidate);
    return (
      from !== null &&
      candidate.owner === unit.owner &&
      (CARRIES[candidate.kind]?.includes(unit.kind) ?? false) &&
      isBeside(from, at)
    );
  });
  if (transports.length === 0) return null;
  // On a factory of its army it may have been built there, which under fog
  // shows as no more than this.
  const site = post.board.tiles[at[1]]?.[at[0]];
  if (site !== undefined && FACTORIES.includes(site.terrain) && site.owner === unit.owner) {
    return null;
  }
  // Walking backwards costs what walking forwards does, give or take the
  // first and last tile: one more step of reach covers the difference.
  if (reachInSight(post, unit.kind, unit.owner, at, 1) === null) return null;
  const kinds = new Set(transports.map((transport) => transport.kind));
  return kinds.size === 1 ? transports[0]!.kind : null;
}

/**
 * The tiles a unit of `kind` could reach from `from` in one move, if every
 * one of them is in sight; null if it could have reached one out of sight.
 *
 * A soldier's move is walked over the terrain, at what each tile costs it,
 * with two more for a power its army has running, and the seat's own units in
 * its way. Any other unit is given its move and two more in every direction,
 * whatever lies there. Either way the reach is never short of the truth, so
 * a unit is never said to have boarded where it may have walked into the fog.
 */
function reachInSight(
  post: Observation,
  kind: UnitKind,
  owner: string,
  from: readonly [number, number],
  slack = 0,
): Set<string> | null {
  const tiles = post.board.tiles;
  const foot = FOOT_MOVE[kind];
  if (foot === undefined) {
    const reach = UNIT_REACH[kind];
    if (reach === undefined) return null;
    const reached = new Set<string>();
    for (let y = from[1] - reach - slack; y <= from[1] + reach + slack; y += 1) {
      for (let x = from[0] - reach - slack; x <= from[0] + reach + slack; x += 1) {
        if (Math.abs(x - from[0]) + Math.abs(y - from[1]) > reach + slack) continue;
        const tile = tiles[y]?.[x];
        if (tile === undefined) continue;
        // A teleporter in reach goes further than the reach does.
        if (tile.terrain === "teleporter" || tile.visibility !== "visible") return null;
        reached.add(tileKey([x, y]));
      }
    }
    return reached;
  }

  const army = post.players?.find((player) => player.id === owner);
  const isPowered = army !== undefined && army.power_state.type !== "none";
  // Sturm walks every tile at the cost of a plain.
  const isLevel = army?.commanders.some((commander) => commander.id === "sturm") ?? false;
  const budget = foot + (isPowered ? POWER_MOVE : 0) + slack;
  const blocked = new Set(
    post.units
      .filter((other) => other.ref.type === "friendly")
      .map((other) => boardPosition(other))
      .filter((at) => at !== null)
      .map(tileKey),
  );
  const spent = new Map<string, number>([[tileKey(from), 0]]);
  const queue: [number, number, number][] = [[from[0], from[1], 0]];
  while (queue.length > 0) {
    queue.sort((a, b) => a[2] - b[2]);
    const [x, y, cost] = queue.shift()!;
    if (cost > (spent.get(tileKey([x, y])) ?? Infinity)) continue;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const next: [number, number] = [x + dx, y + dy];
      const tile = tiles[next[1]]?.[next[0]];
      if (tile === undefined) continue;
      const step = isLevel
        ? FOOT_COST[tile.terrain] === undefined
          ? undefined
          : 1
        : kind === "mech"
          ? MECH_COST[tile.terrain]
          : FOOT_COST[tile.terrain];
      if (step === undefined) continue;
      const total = cost + step;
      if (total > budget) continue;
      // A teleporter goes further than any walk does.
      if (tile.terrain === "teleporter" || tile.visibility !== "visible") return null;
      const key = tileKey(next);
      if (total >= (spent.get(key) ?? Infinity)) continue;
      spent.set(key, total);
      // Nothing walks through the seat's own units.
      if (!blocked.has(key)) queue.push([next[0], next[1], total]);
    }
  }
  return new Set(spent.keys());
}

function tileKey(at: readonly [number, number]): string {
  return `${at[0]},${at[1]}`;
}

/** Where an army builds its units. */
const FACTORIES: readonly Terrain[] = ["base", "airport", "port"];

/** A soldier's move. */
const FOOT_MOVE: Partial<Record<UnitKind, number>> = { infantry: 3, mech: 2 };
/** The most a commander's power adds to a soldier's move. */
const POWER_MOVE = 2;

/** What each terrain costs a soldier to enter; missing where it cannot. */
const FOOT_COST: Partial<Record<Terrain, number>> = {
  airport: 1,
  base: 1,
  bridge: 1,
  city: 1,
  "com-tower": 1,
  hq: 1,
  lab: 1,
  "missile-silo": 1,
  mountain: 2,
  plain: 1,
  port: 1,
  river: 2,
  road: 1,
  shoal: 1,
  teleporter: 1,
  wood: 1,
};
/** A mech climbs and wades at a plain's cost. */
const MECH_COST: Partial<Record<Terrain, number>> = { ...FOOT_COST, mountain: 1, river: 1 };

/**
 * How far a unit that can board a transport might go in one move: its own
 * movement, and two more for what a commander's power can add.
 */
const UNIT_REACH: Partial<Record<UnitKind, number>> = {
  infantry: 5,
  mech: 4,
  recon: 10,
  apc: 8,
  artillery: 7,
  tank: 8,
  "anti-air": 8,
  missile: 6,
  rocket: 7,
  "md-tank": 7,
  "neo-tank": 8,
  "mega-tank": 6,
  "t-copter": 8,
  "b-copter": 8,
  fighter: 11,
  bomber: 9,
  stealth: 8,
  "black-bomb": 11,
};

const FOOT: readonly UnitKind[] = ["infantry", "mech"];
const COPTERS: readonly UnitKind[] = ["t-copter", "b-copter"];

/** What each transport carries. */
const CARRIES: Partial<Record<UnitKind, readonly UnitKind[]>> = {
  apc: FOOT,
  "t-copter": FOOT,
  "black-boat": FOOT,
  lander: [
    "infantry",
    "mech",
    "recon",
    "apc",
    "artillery",
    "tank",
    "anti-air",
    "missile",
    "rocket",
    "md-tank",
    "neo-tank",
    "mega-tank",
  ],
  cruiser: COPTERS,
  carrier: [...COPTERS, "fighter", "bomber", "stealth", "black-bomb"],
};

/** The points a property stands at while nobody is taking it. */
const FULL_CAPTURE_POINTS = 20;
/** A unit's health in full, in the hundredths the engine counts. */
const FULL_HP = 100;

/**
 * A capture is on the tile the unit ends on. A unit that walks off a
 * property it was taking resets the count there, which is no capture.
 */
function findCapture(
  events: readonly ObservedEvent[],
  post: Observation,
  moverTo: readonly [number, number] | null,
): Extract<ObservedEvent, { type: "tile-changed" }> | undefined {
  for (const event of events) {
    if (
      event.type === "tile-changed" &&
      (moverTo === null ? isTakenByUnitOn(post, event) : samePosition(event.position, moverTo)) &&
      (event.reason === "tile-owner-changed" ||
        (event.reason === "capture-changed" &&
          event.tile.capture_points !== undefined &&
          event.tile.capture_points < FULL_CAPTURE_POINTS))
    ) {
      return event;
    }
  }
  return undefined;
}

/** One side of an exchange of fire, as the seat saw it. */
export interface CombatSide {
  kind: UnitKind | null;
  /** Whether the unit is the seat's own; never, to somebody watching. */
  isOwn: boolean;
  /** The player the unit belongs to, where known and not the seat. */
  owner?: PlayerId;
  /** Health before and after, 1 to 10, where the seat was shown it. */
  before: number | null;
  after: number | null;
  isDestroyed: boolean;
}

/**
 * What an action came to, beyond what its log line says: what an attack cost
 * each side, and how far a capture has got. Only what the seat saw is read,
 * so a health hidden from it stays unknown.
 */
export type SeenOutcome =
  | {
      type: "attack";
      /** The tile the target stood on, unless the seat cannot place it. */
      tile: { x: number; y: number } | null;
      attacker: CombatSide;
      defender: CombatSide;
    }
  | {
      /** Fire from out of the seat's sight, on one of its own units. */
      type: "hit";
      tile: { x: number; y: number } | null;
      unit: CombatSide;
    }
  | {
      type: "capture";
      tile: { x: number; y: number };
      terrain: Terrain;
      /** The points still to take, or null once the property has changed hands. */
      left: number | null;
      /** Whether this was the capture's first step. */
      isFirst: boolean;
    };

/**
 * What an action came to. `pre` is the board the seat was shown before it,
 * which the damage is counted from; without it only the health after is
 * known.
 */
export function seenActionOutcome(
  action: SeenAction,
  pre: Observation | null,
  viewer: Viewer = "seat",
): SeenOutcome | null {
  const { events, post } = action;
  const movedAt = events.findIndex((event) => event.type === "unit-moved");
  const moved = movedAt < 0 ? undefined : events[movedAt];
  const movedTo = moved?.type === "unit-moved" ? moved.to : null;

  const combat = events.find((event) => event.type === "combat-engaged");
  if (combat?.type === "combat-engaged") {
    // The seat's own unit, destroyed, is found where it stood before; without
    // that board, it is not placed.
    const tile =
      refPosition(post, combat.defender) ??
      enemyPosition(combat.defender) ??
      (pre ? refPosition(pre, combat.defender) : null);
    // An enemy is known by where it stands: before a move, that was where the
    // move began.
    const attackerFrom =
      combat.attacker.type === "enemy" && tile !== null
        ? enemyStart(events, combat.attacker.position, tile)
        : null;
    return {
      type: "attack",
      tile: boardTile(tile),
      attacker: combatSide(combat.attacker, events, post, pre, attackerFrom, viewer),
      defender: combatSide(combat.defender, events, post, pre, null, viewer),
    };
  }

  // A shot the seat did not see fired still lands on its unit. Only a unit
  // that lost health was hit: firing also spends ammo, which comes as the same
  // kind of change to the shooter, whether its shot fell on a unit, a pipe
  // seam, or was a counter that took nothing.
  if (!events.some(isSeamStruck)) {
    const struck = events.find((event) =>
      event.type === "unit-removed"
        ? event.unit.type === "friendly" && event.reason === "combat"
        : event.type === "unit-changed" && isHurt(event, events, pre),
    );
    if (struck?.type === "unit-changed" || struck?.type === "unit-removed") {
      const unit = combatSide(struck.unit, events, post, pre, null, viewer);
      const tile = refPosition(post, struck.unit) ?? (pre ? refPosition(pre, struck.unit) : null);
      return { type: "hit", tile: boardTile(tile), unit };
    }
  }

  const capture = findCapture(events, post, movedTo);
  if (capture) {
    const before = pre?.board.tiles[capture.position[1]]?.[capture.position[0]];
    const left =
      capture.reason === "tile-owner-changed" ? null : (capture.tile.capture_points ?? null);
    return {
      type: "capture",
      tile: { x: capture.position[0], y: capture.position[1] },
      terrain: before?.terrain ?? capture.tile.terrain,
      left,
      // A step takes at most 10 points, so one that leaves fewer than 10 is
      // not the first; the board before says for certain.
      isFirst: before
        ? (before.capture_points ?? FULL_CAPTURE_POINTS) >= FULL_CAPTURE_POINTS
        : left !== null && left >= FULL_CAPTURE_POINTS / 2,
    };
  }
  return null;
}

/** A pipe seam worn down by a shot. */
function isSeamStruck(event: ObservedEvent): boolean {
  return event.type === "tile-changed" && event.reason === "destructible-damaged";
}

/**
 * Whether a change by combat to the seat's own unit took health from it. The
 * board before says for certain. Without it, a unit at full health took
 * nothing, and a unit that acted in this action (it fired, or moved) was the
 * shooter, not the target.
 */
function isHurt(
  event: Extract<ObservedEvent, { type: "unit-changed" }>,
  events: readonly ObservedEvent[],
  pre: Observation | null,
): boolean {
  if (event.unit.type !== "friendly" || event.reason !== "combat") return false;
  const after = event.state.hp;
  if (typeof after !== "number") return false;
  const before = pre ? unitOf(pre, event.unit, null)?.hp : undefined;
  if (typeof before === "number") return after < before;
  const isActor = events.some(
    (other) =>
      (other.type === "unit-moved" ||
        (other.type === "unit-changed" && other.reason === "attack")) &&
      sameUnit(other.unit, event.unit),
  );
  return !isActor && after < FULL_HP;
}

function boardTile(position: readonly [number, number] | null): { x: number; y: number } | null {
  return position === null ? null : { x: position[0], y: position[1] };
}

/**
 * Where an enemy attacker stood before the action, when it moved to fire. A
 * move the seat watched says so; a unit that moved and then fell to the reply
 * never stands where it stopped, so the seat is told only that it left its
 * first tile, or that it was removed there, an enemy being named by the tile
 * it held before the action.
 */
function enemyStart(
  events: readonly ObservedEvent[],
  firedFrom: readonly [number, number],
  target: readonly [number, number],
): [number, number] | null {
  for (const event of events) {
    if (event.type === "combat-engaged") break;
    if (event.type === "unit-moved" && samePosition(event.to, firedFrom)) return event.from;
    if (event.type === "unit-disappeared" && !samePosition(event.position, firedFrom)) {
      return event.position;
    }
  }
  const removed = events.find(
    (event) =>
      event.type === "unit-removed" &&
      isCombatReason(event.reason) &&
      event.unit.type === "enemy" &&
      !samePosition(event.unit.position, firedFrom) &&
      !samePosition(event.unit.position, target),
  );
  return removed?.type === "unit-removed" ? enemyPosition(removed.unit) : null;
}

/** A unit taken off the board by the shot, or by the reply to it. */
function isCombatReason(reason: string): boolean {
  return reason === "combat" || reason === "combat-counter";
}

/** One side of the exchange: what it was before, what is left of it, if anything. */
function combatSide(
  ref: ObservedUnitRef,
  events: readonly ObservedEvent[],
  post: Observation,
  pre: Observation | null,
  preFrom: readonly [number, number] | null,
  viewer: Viewer,
): CombatSide {
  const before = pre ? unitOf(pre, ref, preFrom) : undefined;
  const isDestroyed =
    events.some(
      (event) =>
        event.type === "unit-removed" &&
        isCombatReason(event.reason) &&
        (sameUnit(event.unit, ref) ||
          (preFrom !== null &&
            event.unit.type === "enemy" &&
            samePosition(event.unit.position, preFrom))),
    ) ||
    // A unit that was hiding goes out of sight alive once nothing stands
    // beside it, so only one the board before shows in plain sight is taken
    // for gone.
    (ref.type === "enemy" &&
      preFrom !== null &&
      before !== undefined &&
      before.concealment !== "hidden" &&
      leftAndGone(events, post, preFrom, ref.position));
  const after = isDestroyed ? undefined : unitOf(post, ref, null);
  const owner = (after ?? before)?.owner;
  const isOwn = viewer === "seat" && ref.type === "friendly";
  const other = isOwn ? undefined : owner;
  return {
    kind: after?.kind ?? before?.kind ?? null,
    isOwn,
    ...(other === undefined ? {} : { owner: other }),
    before: before ? shownHealth(before) : null,
    after: isDestroyed ? 0 : after ? shownHealth(after) : null,
    isDestroyed,
  };
}

/**
 * Whether an enemy that left `from` to fire from `at` is gone: it left the
 * seat's sight at its first tile, and the tile it fired from is in sight with
 * nothing on it. One that moved into the fog to fire is not taken for dead.
 */
function leftAndGone(
  events: readonly ObservedEvent[],
  post: Observation,
  from: readonly [number, number],
  at: readonly [number, number],
): boolean {
  const left = events.some(
    (event) => event.type === "unit-disappeared" && samePosition(event.position, from),
  );
  const tile = post.board.tiles[at[1]]?.[at[0]];
  return left && tile?.visibility === "visible" && unitAt(post, at) === null;
}

/** The unit a reference names on a board; an enemy, by where it stands (or stood). */
function unitOf(
  board: Observation,
  ref: ObservedUnitRef,
  at: readonly [number, number] | null,
): ObservedUnit | undefined {
  if (ref.type === "friendly") return board.units.find((unit) => sameRef(unit.ref, ref));
  const position = at ?? ref.position;
  return board.units.find(
    (unit) => unit.location.type === "board" && samePosition(unit.location.position, position),
  );
}

/** The health the board draws on a unit, 1 to 10, unless it is hidden. */
function shownHealth(unit: ObservedUnit): number | null {
  if (unit.hp === "hidden") return null;
  return typeof unit.hp === "number" ? Math.ceil(unit.hp / 10) : unit.hp.displayed;
}

/** Whether two references name the same unit. */
function sameUnit(a: ObservedUnitRef, b: ObservedUnitRef): boolean {
  if (a.type === "friendly" || b.type === "friendly") return sameRef(a, b);
  return samePosition(a.position, b.position);
}

function enemyPosition(ref: ObservedUnitRef): [number, number] | null {
  return ref.type === "enemy" ? ref.position : null;
}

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

/** The unit on a tile, if the seat can see one there. */
function unitOn(board: Observation, position: readonly [number, number]): ObservedUnit | undefined {
  return board.units.find(
    (candidate) =>
      candidate.location.type === "board" && samePosition(candidate.location.position, position),
  );
}

/** The kind of the unit on a tile, if the seat can see one there. */
function unitAt(board: Observation, position: readonly [number, number]): UnitKind | null {
  return unitOn(board, position)?.kind ?? null;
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
  const unit = unitOn(post, event.position);
  if (unit === undefined) return false;
  return event.reason !== "tile-owner-changed" || event.tile.owner === unit.owner;
}

function boardPosition(unit: ObservedUnit): [number, number] | null {
  return unit.location.type === "board" ? unit.location.position : null;
}

/**
 * The kind of the transport the seat's own cargo rode in on the board before
 * it was put down, as either board holds the transport.
 */
function carrierKind(pre: Observation, post: Observation, cargo: ObservedUnitRef): UnitKind | null {
  const rode = unitOf(pre, cargo, null)?.location;
  if (rode?.type !== "cargo") return null;
  const transport: ObservedUnitRef = { type: "friendly", unit: rode.transport };
  return kindOf(pre, transport) ?? kindOf(post, transport);
}

type Appeared = Extract<ObservedEvent, { type: "unit-appeared" }>;

/**
 * An enemy transport and the cargo it put down, both come into sight in one
 * order: the cargo beside the transport, of its army, and of a kind it carries.
 */
function transportUnloadingInSight(
  events: readonly ObservedEvent[],
): { transport: Appeared; cargo: Appeared } | null {
  const appeared = events.filter(
    (event): event is Appeared => event.type === "unit-appeared" && event.unit.ref.type === "enemy",
  );
  for (const transport of appeared) {
    const carries = CARRIES[transport.unit.kind];
    if (carries === undefined) continue;
    const cargo = appeared.find(
      (other) =>
        other !== transport &&
        other.unit.owner === transport.unit.owner &&
        carries.includes(other.unit.kind) &&
        isBeside(other.position, transport.position),
    );
    if (cargo !== undefined) return { transport, cargo };
  }
  return null;
}

/** Whether two tiles share an edge. */
function isBeside(a: readonly [number, number], b: readonly [number, number]): boolean {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) === 1;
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
