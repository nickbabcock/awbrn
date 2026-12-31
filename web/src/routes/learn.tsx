import { createFileRoute } from "@tanstack/react-router";
import { LearnPage } from "#/learn/LearnPage.tsx";
import { lessonById } from "#/learn/lessons.ts";
import { pageHead } from "#/site_head.ts";

export interface LearnSearch {
  lesson?: string;
}

export const Route = createFileRoute("/learn")({
  validateSearch: (search: Record<string, unknown>): LearnSearch => {
    const lesson = lessonById(String(search.lesson))?.id;
    return lesson ? { lesson } : {};
  },
  head: () => pageHead("Learn to play"),
  component: LearnRouteComponent,
});

function LearnRouteComponent() {
  return <LearnPage lessonId={Route.useSearch().lesson} />;
}
