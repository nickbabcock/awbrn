import { useRouterState } from "@tanstack/react-router";

/**
 * The search a key to `/auth` carries, so that signing in or creating an
 * account comes back to this page, with the invite its address may hold.
 */
export function useSignInSearch(): { redirect?: string } {
  // Without the hash, which the server never sees.
  const here = useRouterState({
    select: ({ location }) => location.pathname + location.searchStr,
  });
  return { redirect: here === "/" ? undefined : here };
}
