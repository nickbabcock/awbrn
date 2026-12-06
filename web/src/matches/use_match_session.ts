import { useState } from "react";
import { useStore } from "zustand";
import type { MatchBoardKey } from "#/engine/game_runner.ts";
import { MatchSession, type SessionEngine } from "./match_session.ts";
import type { MatchSessionState } from "./match_session_machine.ts";

/**
 * The React side of the match session: the page makes one session, once,
 * and each component reads the slice of its state it shows, so an action
 * landing renders only what it changed.
 */

/**
 * The page's session, made once for the page. The page lends it the socket
 * and its sinks with {@link MatchSession.bind}, in an effect that takes them
 * back, so a StrictMode remount binds the same session again.
 */
export function useMatchSession(engine: SessionEngine, board: MatchBoardKey): MatchSession {
  const [session] = useState(() => new MatchSession(engine, board));
  return session;
}

/**
 * A slice of the session's state, read again only when the session moves.
 * A selector that builds an object is wrapped in `useShallow`, so the
 * component renders only when one of its fields changed.
 */
export function useSession<T>(session: MatchSession, selector: (state: MatchSessionState) => T): T {
  return useStore(session.store, selector);
}
