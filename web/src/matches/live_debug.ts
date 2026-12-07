import type { GameRunner } from "#/engine/game_runner.ts";
import type { LiveFeedReport } from "#/wasm/awbrn_wasm.js";
import type { MatchSession } from "./match_session.ts";

/**
 * Where a live match stands, as the page and the engine each hold it: the
 * number of the last action the page was sent, and the engine's live board,
 * whether it is being read, and the moves it holds. A board that stops taking
 * moves says why: read still, the page sent no more, or the moves are held
 * for a board other than the one in play, as one asked for and not yet laid.
 */
export interface LiveDebugState extends LiveFeedReport {
  /** The session's last action, null before the match's board is sent. */
  liveIndex: number | null;
}

declare global {
  interface Window {
    /** `window.__awbrnLive.state()`, in development on a match page. */
    __awbrnLive?: { state(): Promise<LiveDebugState> };
  }
}

/**
 * Points `window.__awbrnLive` at the match page's session and runner. The
 * function returned takes it away again, unless another page has taken it
 * since.
 */
export function installLiveDebug(runner: GameRunner, session: MatchSession): () => void {
  if (typeof window === "undefined") return () => {};
  const api = {
    state: async (): Promise<LiveDebugState> => {
      const feed = await (await runner.debug()).liveFeed();
      return { ...feed, liveIndex: session.getState().liveIndex };
    },
  };
  window.__awbrnLive = api;
  return () => {
    if (window.__awbrnLive === api) delete window.__awbrnLive;
  };
}
