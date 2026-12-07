import { useEffect, useState } from "react";
import { useStore } from "zustand";
import type { MatchBoardKey } from "#/engine/game_runner.ts";
import { MatchSession, type SessionEngine, type SessionMatch } from "./match_session.ts";
import type { MatchSessionState } from "./match_session_machine.ts";

/**
 * The React side of the match session: the page makes one session, once,
 * and each component reads the slice of its state it shows, so an action
 * landing renders only what it changed.
 */

/**
 * The page's session, made once for the page. Every argument is read once,
 * as the session is made: `fixed` is what the page knows of its match that
 * the socket does not say (the army each seat sits in, and the fog), which
 * holds for a page keyed by its match. A fresh object of the same contents
 * each render is expected; a change of contents is a caller's mistake, and
 * says so in development. The page lends the session the socket and its
 * sinks with {@link MatchSession.bind}, in an effect that takes them back, so
 * a StrictMode remount binds the same session again.
 */
export function useMatchSession(
  engine: SessionEngine,
  board: MatchBoardKey,
  fixed: SessionMatch,
): MatchSession {
  const [made] = useState(() => ({
    session: new MatchSession(engine, board, fixed),
    fixed: sameMatch(fixed),
  }));
  const now = sameMatch(fixed);
  useEffect(() => {
    if (import.meta.env.DEV && now !== made.fixed) {
      console.warn(
        "useMatchSession: the match's players or fog changed under its page; the session keeps those it was made with.",
      );
    }
  }, [made, now]);
  return made.session;
}

/** What the session reads of `fixed`, as one comparable string. */
function sameMatch({ players, isFogged }: SessionMatch): string {
  return JSON.stringify({ players, isFogged });
}

/**
 * A slice of the session's state, read again only when the session moves.
 * A selector that builds an object is wrapped in `useShallow`, so the
 * component renders only when one of its fields changed.
 */
export function useSession<T>(session: MatchSession, selector: (state: MatchSessionState) => T): T {
  return useStore(session.store, selector);
}
