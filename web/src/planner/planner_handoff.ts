/**
 * A move planner file chosen on a page that cannot read it, handed to the
 * planner. A page is a client-side route, so the file waits here, in memory,
 * for the planner to take it when it opens.
 */
let waiting: File | null = null;

/** Leave `file` for the planner to open next. */
export function handPlannerFile(file: File): void {
  waiting = file;
}

/** The file left for the planner, once: taking it clears it. */
export function takePlannerFile(): File | null {
  const file = waiting;
  waiting = null;
  return file;
}

/**
 * Whether `text` is an AWBW move planner file rather than a replay archive.
 * A planner file is a JSON object holding the board's units and buildings,
 * which no replay archive does.
 */
export function isMovePlannerText(text: string): boolean {
  // A replay archive can be large, and is read again by the engine: one
  // without the planner's keys is not parsed here at all.
  if (!text.includes('"unitsState"')) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "unitsState" in value &&
    "buildingsState" in value
  );
}
