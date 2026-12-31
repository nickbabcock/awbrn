import { useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { LessonMap, type Victory } from "./LessonMap.tsx";
import { LessonScreen } from "./LessonScreen.tsx";
import type { LessonFile } from "./lesson.ts";
import { lessonById, LESSONS } from "./lessons.ts";
import { readTaken, writeTaken } from "./progress.ts";

/** The lessons: one being played, or the map of all nine. A first visit goes straight to a board. */
export function LearnPage({ lessonId }: { lessonId?: string }) {
  const navigate = useNavigate({ from: "/learn" });
  // Only this browser knows, so the server draws neither.
  const [taken, setTaken] = useState<readonly string[] | null>(null);
  const [victory, setVictory] = useState<Victory | null>(null);
  const lesson = lessonById(lessonId);

  const arrive = useEffectEvent(async () => {
    const stored = readTaken();
    if (stored === null && !lesson) {
      await navigate({ search: { lesson: LESSONS[0]!.id }, replace: true });
    }
    if (stored === null) writeTaken([]);
    setTaken(stored ?? []);
  });
  useEffect(() => void arrive(), []);

  const start = ({ id }: LessonFile) => {
    setVictory(null);
    void navigate({ search: { lesson: id } });
  };
  if (taken === null) return <ShellMode mode="pushed" />;
  if (lesson) {
    return (
      <LessonScreen
        key={lesson.id}
        lesson={lesson}
        onWin={(standing) => {
          const next = taken.includes(lesson.id) ? taken : [...taken, lesson.id];
          setTaken(next);
          writeTaken(next);
          setVictory({ lesson, standing });
          void navigate({ search: {} });
        }}
      />
    );
  }
  return <LessonMap onStart={start} taken={taken} won={victory} />;
}
