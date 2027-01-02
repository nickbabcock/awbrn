import { useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { LessonMap, type Victory } from "./LessonMap.tsx";
import { LessonScreen } from "./LessonScreen.tsx";
import type { LessonFile } from "./lesson.ts";
import { lessonById, LESSONS } from "./lessons.ts";
import { readTaken, store } from "./progress.ts";

/** The lessons: one being played, or the map of all nine. A first visit goes straight to a board. */
export function LearnPage({ lessonId }: { lessonId?: string }) {
  const navigate = useNavigate({ from: "/learn" });
  // Only this browser knows, so the server draws neither.
  const [taken, setTaken] = useState<readonly string[] | null>(null);
  const [victory, setVictory] = useState<Victory | null>(null);
  const [isBack, setIsBack] = useState(false);
  const lesson = lessonById(lessonId);

  const arrive = useEffectEvent(async () => {
    const stored = readTaken();
    if (stored === null && !lesson) {
      await navigate({ search: { lesson: LESSONS[0]!.id }, replace: true });
    }
    setTaken(stored ?? store([]));
  });
  useEffect(() => void arrive(), []);

  // However a lesson is opened, the last victory is over.
  useEffect(() => {
    if (!lesson) return;
    setVictory(null);
    setIsBack(true);
  }, [lesson]);

  const start = ({ id }: LessonFile) => void navigate({ search: { lesson: id } });
  if (taken === null) return <ShellMode mode="pushed" />;
  if (lesson) {
    return (
      <LessonScreen
        key={lesson.id}
        lesson={lesson}
        onLeave={() => void navigate({ search: {} })}
        onWin={(standing) => {
          // Without storage, what this page knows is all there is.
          setTaken(store([...taken, lesson.id]));
          setVictory({ lesson, standing });
        }}
      />
    );
  }
  return <LessonMap isBack={isBack} onStart={start} taken={taken} won={victory} />;
}
