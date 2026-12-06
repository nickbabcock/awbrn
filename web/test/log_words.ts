import { lineWords } from "#/matches/components/board_announcements.ts";
import type { Viewer } from "#/matches/components/transition_summary.ts";
import type { LogLine, OwnerNames } from "#/matches/log_line.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";

/** A line as its log row shows it: the unit drawn, the verb, what it was done to, and where. */
export interface ShownLine {
  unit: UnitKind | null;
  verb: string;
  object?: string;
  subject?: string;
  tile: { x: number; y: number } | null;
}

/**
 * What the page shows of a line, so a test that reads a line pins the words
 * the viewer is shown, made where the page makes them, for the viewer the
 * line was made for. Null passes through.
 */
export function shown(
  line: LogLine | null | undefined,
  names: OwnerNames = () => null,
  viewer: Viewer = "seat",
) {
  if (line === null || line === undefined) return null;
  const { unit, verb, object, subject, tile } = lineWords(line, { viewer, names });
  const words: ShownLine = { unit, verb, tile };
  if (object !== undefined) words.object = object;
  if (subject !== undefined) words.subject = subject;
  return words;
}
