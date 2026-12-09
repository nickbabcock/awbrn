import { useSuspenseQuery } from "@tanstack/react-query";
import { sessionQueryOptions } from "./auth.queries";
import type { ClientSession } from "./session";

export function useAppSession(): ClientSession | null {
  return useSuspenseQuery(sessionQueryOptions()).data;
}
