/**
 * A match host to test against: a small fogged strip, a turn played on it,
 * and sockets that record what the host sends them.
 */
import { vi } from "vitest";
import type { AwbwMapData } from "#/awbw/schemas.ts";
import { awbrnMapDocumentSchema, type AwbrnMapDocument } from "#/maps/map_document.ts";
import type { MatchDurableObject } from "#/matches/match_durable_object.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import { defaultMatchClock, type MatchSetup } from "#/matches/schemas.ts";
import { initSync, WasmMatch, type StoredActionEvent } from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import { socketSession } from "./signed_in.ts";

initSync({ module: serverWasmModule });

const WIDTH = 16;
const HEIGHT = 5;
const PLAIN = 1;
const OS_HQ = 42;
const BM_HQ = 47;

export const unit = (x: number, y: number, kind: string, faction: string) => ({
  position: [x, y] as [number, number],
  unit: kind,
  faction,
  hp: 10,
});

export const FOG_STRIP_UNITS = [
  unit(3, 2, "infantry", "os"),
  unit(6, 2, "artillery", "bm"),
  unit(6, 4, "apc", "bm"),
  unit(12, 0, "tank", "bm"),
  unit(5, 2, "infantry", "bm"),
];

/**
 * A fixed secret for a match a test builds, so that every run rolls the same
 * luck. A match the host starts is given a fresh one.
 */
export const TEST_RNG_SEED = "5eed".repeat(8);

/** The armies of `crowdedAwbwMap`, by id, each with the terrain id of its HQ. */
export const CROWDED_ARMIES = [
  { factionId: 1, hq: 42 },
  { factionId: 2, hq: 47 },
  { factionId: 3, hq: 52 },
  { factionId: 4, hq: 57 },
  { factionId: 6, hq: 85 },
  { factionId: 7, hq: 90 },
  { factionId: 5, hq: 95 },
  { factionId: 8, hq: 100 },
  { factionId: 9, hq: 120 },
  { factionId: 10, hq: 125 },
  { factionId: 16, hq: 153 },
  { factionId: 17, hq: 160 },
  { factionId: 19, hq: 167 },
  { factionId: 20, hq: 174 },
  { factionId: 21, hq: 185 },
  { factionId: 22, hq: 192 },
] as const;

/**
 * A plain that seats sixteen, the most a map on AWBW does, with an HQ for
 * each army along its top edge.
 */
export function crowdedAwbwMap(): AwbwMapData {
  return {
    Name: "Crowd",
    Author: "test",
    "Player Count": CROWDED_ARMIES.length,
    "Published Date": "2026-01-01",
    "Size X": CROWDED_ARMIES.length,
    "Size Y": 5,
    // AWBW lists a map's terrain by column.
    "Terrain Map": CROWDED_ARMIES.map(({ hq }) => [hq, PLAIN, PLAIN, PLAIN, PLAIN]),
    "Predeployed Units": [],
  };
}

/**
 * A plain under fog. Orange Star holds one Infantry at 3, 2, which sees two
 * tiles round it. Blue Moon stands just outside that: an Artillery three tiles
 * off, an APC in the fog behind it, a Tank far away, and one Infantry in sight.
 */
export function fogSetup(fogEnabled = true, units = FOG_STRIP_UNITS): MatchSetup {
  const terrain = Array.from({ length: WIDTH * HEIGHT }, () => PLAIN);
  terrain[2 * WIDTH + 0] = OS_HQ;
  terrain[2 * WIDTH + 15] = BM_HQ;
  const map: AwbrnMapDocument = awbrnMapDocumentSchema.parse({
    map_format: 1,
    width: WIDTH,
    height: HEIGHT,
    terrain,
    units,
    metadata: { name: "Fog strip", author: "test", player_count: 2 },
  });
  return {
    matchId: "seatsummary01",
    mapId: "000000000001",
    revision: 1,
    map,
    players: [
      { userId: "user_os", factionId: 1, team: null, startingFunds: 0, coId: 1 },
      { userId: "user_bm", factionId: 2, team: null, startingFunds: 0, coId: 1 },
    ],
    fogEnabled,
    startingFunds: 0,
    clock: defaultMatchClock,
    creatorUserId: "user_os",
    rngSeed: TEST_RNG_SEED,
  };
}

/** Blue Moon's unit on a tile, as Blue Moon sees it. */
export function blueUnitAt(game: WasmMatch, x: number, y: number): number {
  for (const { ref, location } of game.playerGameState(1).observation.units) {
    if (
      ref.type === "friendly" &&
      location.type === "board" &&
      location.position[0] === x &&
      location.position[1] === y
    ) {
      return ref.unit;
    }
  }
  throw new Error(`no Blue Moon unit at ${x}, ${y}`);
}

/**
 * Orange Star ends its turn. Blue Moon then moves its Tank inside the fog,
 * fires the Artillery from the fog at the Infantry, walks its Infantry out of
 * sight into the APC, and ends its turn.
 */
export function playFogTurn(fogEnabled = true): {
  setup: MatchSetup;
  events: StoredActionEvent[];
  /** What the host sends somebody watching, after each action. */
  watched: unknown[];
  /** What the host sends a watcher who opens the match after the turn. */
  opening: unknown;
} {
  const setup = fogSetup(fogEnabled);
  const game = new WasmMatch(setup);
  const events: StoredActionEvent[] = [];
  const watched: unknown[] = [];
  const play = (slot: number, command: PlayerCommand) => {
    const response = game.process_action(slot, command);
    events.push(response.storedActionEvent);
    watched.push(response.spectatorMessage);
  };

  play(0, { type: "endTurn" });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 12, 0),
    path: [
      { x: 12, y: 0 },
      { x: 12, y: 1 },
      { x: 12, y: 2 },
      { x: 12, y: 3 },
      { x: 12, y: 4 },
    ],
    action: { type: "wait" },
  });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 6, 2),
    path: [{ x: 6, y: 2 }],
    action: { type: "attack", target: { x: 3, y: 2 } },
  });
  play(1, {
    type: "moveUnit",
    unit_id: blueUnitAt(game, 5, 2),
    path: [
      { x: 5, y: 2 },
      { x: 5, y: 3 },
      { x: 6, y: 3 },
      { x: 6, y: 4 },
    ],
    action: { type: "load", transport_id: blueUnitAt(game, 6, 4) },
  });
  play(1, { type: "endTurn" });
  const opening = game.spectatorGameState();
  game.free();
  return { setup, events, watched, opening };
}

/**
 * What the host sends the connections it accepted, from now on or from the
 * last `clear`. Only its own sockets are read, and every socket still sends:
 * one that swallowed what it was given would swallow the test runner's own
 * report of a failure, and the run would never end.
 */
export function readHostSends(instance: MatchDurableObject) {
  const send = vi.spyOn(WebSocket.prototype, "send");
  let from = send.mock.calls.length;
  return {
    sent(): { type: string; activeSlot?: number }[] {
      const host = new Set(instance["ctx"].getWebSockets());
      return send.mock.calls.flatMap(([text], index) =>
        index >= from && host.has(send.mock.contexts[index] as WebSocket)
          ? [JSON.parse(String(text))]
          : [],
      );
    },
    /** What the host sent one of its connections alone. */
    sentTo(ws: WebSocket): { type: string }[] {
      return send.mock.calls.flatMap(([text], index) =>
        index >= from && send.mock.contexts[index] === ws ? [JSON.parse(String(text))] : [],
      );
    },
    clear() {
      from = send.mock.calls.length;
    },
  };
}

/** Close the host's connections and clear its alarm, however the test ended. */
export async function closeHost(instance: MatchDurableObject): Promise<void> {
  for (const ws of instance["ctx"].getWebSockets()) ws.close(1000, "the test is over");
  await instance["ctx"].storage.deleteAlarm();
}

/**
 * A socket the host answers on, signed in as one seat or as nobody. It keeps
 * what the host attaches to it, as a hibernating socket does.
 */
export function socket(slotIndex: number | null, userId: string) {
  const sent: unknown[] = [];
  let attachment: unknown = { ...socketSession(), userId, slotIndex };
  const ws = {
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value);
    },
    send: (text: string) => sent.push(JSON.parse(text)),
  } as unknown as WebSocket;
  return { ws, sent };
}

/**
 * Every unit a message names, at any depth, but the map's: the units a map
 * opens with are the map's own, published with it.
 */
export function unitsIn(message: unknown): unknown[] {
  if (Array.isArray(message)) return message.flatMap(unitsIn);
  if (typeof message !== "object" || message === null) return [];
  return Object.entries(message).flatMap(([key, value]) =>
    key === "map"
      ? []
      : key === "units" && Array.isArray(value)
        ? [...value, ...unitsIn(value)]
        : unitsIn(value),
  );
}
