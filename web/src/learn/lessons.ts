import type { LessonFile } from "./lesson.ts";
import air from "./lessons/air.json";
import capture from "./lessons/capture.json";
import fight from "./lessons/fight.json";
import fog from "./lessons/fog.json";
import match from "./lessons/match.json";
import power from "./lessons/power.json";
import range from "./lessons/range.json";
import sea from "./lessons/sea.json";
import supply from "./lessons/supply.json";

/** In the order they are offered. JSON is typed too widely to be checked against `LessonFile`. */
export const LESSONS = [
  fight,
  capture,
  range,
  supply,
  power,
  sea,
  air,
  fog,
  match,
] as unknown as readonly LessonFile[];

/** Where each lesson's ground lies on the map of all nine, by its row. */
export const REGIONS = [
  ["range", "supply", "fog"],
  ["capture", "power", "air"],
  ["fight", "sea", "match"],
] as const;

export const lessonById = (id: string | undefined) => LESSONS.find((lesson) => lesson.id === id);

/** The lesson after this one, and after the last the first not yet won. */
export function nextLesson(id: string | undefined, taken: readonly string[]): LessonFile {
  const at = LESSONS.findIndex((lesson) => lesson.id === id) + 1;
  const ahead = [...LESSONS.slice(at), ...LESSONS.slice(0, at)];
  return ahead.find((lesson) => !taken.includes(lesson.id)) ?? ahead[0]!;
}
