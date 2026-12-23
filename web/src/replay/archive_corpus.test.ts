import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { readArchiveOutline } from "./archive_outline.ts";

const REPLAYS = new URL("../../../assets/replays/", import.meta.url);

/** The actions the engine reads in each archive of the repository. */
const ACTIONS: Record<string, number> = {
  "1362397.zip": 1796,
  "1391406.zip": 1007,
  "1403019.zip": 3196,
  "1419680.zip": 631,
  "1468032_landfall_2025-12-22.zip": 4795,
  "1563018.zip": 690,
  "replay_1109718_legacy-game-over.zip": 2073,
  "replay_1356213_sonja-masked-hp.zip": 509,
  "replay_1442615_von-bolt-fog.zip": 1477,
  "replay_1578186_d-day_2026-01-14.zip": 847,
  "replay_1598747_null-min-rating.zip": 505,
  "replay_1633458_fog-omitted-hp.zip": 912,
  "replay_1699315_missle-bomb_2026-07-28.zip": 4,
  "replay_1714117_labs_2026-08-21.zip": 6,
  "replay_1714166_rout_2026-08-21.zip": 2,
  "replay_1714167_hq-cap_2026-08-21.zip": 7,
  "replay_1714169_cap-limit_2026-08-21.zip": 11,
  "replay_1714171_day-limit_2026-08-21.zip": 12,
  "replay_1714172_day-limit-draw_2026-08-21.zip": 10,
  "replay_1714174_timeout_2026-08-21.zip": 1,
  "replay_799996_legacy-turn-start.zip": 260,
  "replay_990706_capture-elimination.zip": 365,
};

/**
 * The screen drops an outline that does not count the engine's actions, and
 * the log and the day ticks go with it.
 */
it("outlines every archive with the engine's count of its actions", async () => {
  const read: Record<string, number | null> = {};
  for (const name of readdirSync(REPLAYS).filter((name) => name.endsWith(".zip"))) {
    const outline = await readArchiveOutline(readFileSync(new URL(name, REPLAYS)));
    read[name] = outline === null ? null : outline.length - 1;
  }
  expect(read).toEqual(ACTIONS);
});

const turn = (json: string) =>
  Buffer.from(`p:1;d:1;a:a:3:{i:0;i:1;i:1;i:1;i:2;a:1:{i:0;s:${json.length}:"${json}";}}\n`);

it("reads past bytes in a turn that look like the start of the next", async () => {
  // Stored, not compressed, so the bytes stand in the file as they are.
  const lookalike = Buffer.concat([
    turn('{"action":"End"}'),
    Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3, 0x0a]),
  ]);
  const members = [gzipSync(lookalike, { level: 0 }), gzipSync(turn('{"action":"End"}'))];
  // Another system's member, as some archives open with one.
  members[1]![9] = 0xff;
  const outline = await readArchiveOutline(storedZip("a1", Buffer.concat(members)));
  expect(outline).toHaveLength(3);
});

/** A one-entry .zip that stores its file as is. */
function storedZip(name: string, content: Buffer): Uint8Array {
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + content.length, 16);
  return Buffer.concat([local, Buffer.from(name), content, central, Buffer.from(name), end]);
}
