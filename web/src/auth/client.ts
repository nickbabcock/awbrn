import { createAuthClient } from "better-auth/react";

/**
 * better-auth's browser client, for signing in, up and out.
 *
 * Don't read the session through it. Over HTTP, `/get-session` answers with
 * only the `ClientSession` view (see `session_guard.ts`), so
 * `authClient.getSession` and `useSession` are typed with fields they never
 * get. Pages read the session through `getSessionFn` instead.
 */
export const authClient: ReturnType<typeof createAuthClient> = createAuthClient();
