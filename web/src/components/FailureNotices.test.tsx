import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BoardFailedNotice,
  EngineFailedNotice,
  MatchStoppedNotice,
  PlannerErrorNotice,
  PlannerNoBoardNotice,
  ReplayFailedNotice,
} from "#/components/FailureNotices.tsx";
import {
  createInitialSession,
  reduceSession,
  type SessionEvent,
} from "#/matches/match_session_machine.ts";
import { pageSlice } from "#/matches/match_session_slices.ts";
import { buttons, textOf } from "../../test/markup.ts";

const ignore = () => {};

/** The roles in `html`, in document order. */
const roles = (html: string) => Array.from(html.matchAll(/\srole="([^"]*)"/g), ([, role]) => role);

describe("the notice of an engine that failed", () => {
  it.each([
    ["crashed", "The game crashed"],
    ["unstarted", "The game could not start"],
    ["noWebgl2", "This browser cannot draw the board"],
  ] as const)("says it %s, what is lost, and to reload", (failure, title) => {
    const html = renderToStaticMarkup(
      <EngineFailedNotice failure={failure} lost="Edits are lost." />,
    );
    expect(roles(html)).toContain("alert");
    expect(textOf(html)).toContain(title);
    expect(textOf(html)).toContain("Edits are lost.");
    expect(buttons(html).map((key) => key.name)).toEqual(["Reload page"]);
  });
});

describe("the match page's notice of a board that failed", () => {
  it("says a board that did not load in the engine's words, with Try again", () => {
    const html = renderToStaticMarkup(
      <BoardFailedNotice
        failure={{ status: "failed", words: "the board's map did not load", hasOpened: false }}
        onRetry={ignore}
      />,
    );
    expect(roles(html)).toContain("alert");
    expect(textOf(html)).toContain("The board could not be loaded");
    expect(textOf(html)).toContain("the board's map did not load");
    expect(buttons(html).map((key) => key.name)).toEqual(["Try again"]);
  });

  it("says a match that could not be set up on its board was not opened, and what Try again does", () => {
    const html = renderToStaticMarkup(
      <BoardFailedNotice
        failure={{
          status: "failed",
          words: "the match's position could not be set up on its map: unknown player 3",
          hasOpened: true,
        }}
        onRetry={ignore}
      />,
    );
    expect(roles(html)).toContain("alert");
    const text = textOf(html);
    expect(text).toContain("The match could not be opened");
    expect(text).toContain("Try again loads the match as it stands.");
    // The engine's words are for the log, not the player.
    expect(text).not.toContain("unknown player");
    expect(buttons(html).map((key) => key.name)).toEqual(["Try again"]);
  });
});

describe("the match page's notice of a match the server stopped", () => {
  it.each([
    ["crashed", "The game engine stopped", "Try again"],
    ["voided", "This match was voided", "Reload"],
    ["superseded", "The match is open elsewhere", "Try again"],
    ["failed", "The match stopped updating", "Try again"],
  ] as const)("says it %s, with the way on", (stopped, title, key) => {
    const html = renderToStaticMarkup(<MatchStoppedNotice onRetry={ignore} stopped={stopped} />);
    expect(textOf(html)).toContain(title);
    expect(buttons(html).map((button) => button.name)).toEqual([key]);
  });
});

describe("the match page's board, from the session to its notice", () => {
  /** The notice the page draws for the session after `events`, or null for none. */
  function noticeAfter(events: SessionEvent[]): string | null {
    const state = events.reduce(
      (state, event) => reduceSession(state, event).state,
      createInitialSession(),
    );
    const { boardError } = pageSlice(state);
    return boardError === null
      ? null
      : textOf(renderToStaticMarkup(<BoardFailedNotice failure={boardError} onRetry={ignore} />));
  }
  const asked: SessionEvent = { type: "boardAsked", ticket: 1, kind: "live", isAgain: false };

  it("says the match could not be opened once a board that opened fails", () => {
    const opened: SessionEvent = { type: "boardEnded", ticket: 1, outcome: { kind: "opened" } };
    expect(noticeAfter([asked, opened])).toBeNull();
    const notice = noticeAfter([
      asked,
      opened,
      { type: "boardEnded", ticket: 1, outcome: { kind: "broken", words: "unknown player 0" } },
    ]);
    expect(notice).toContain("The match could not be opened");
  });

  it("says the board could not be loaded when it failed before it opened", () => {
    const notice = noticeAfter([
      asked,
      { type: "boardEnded", ticket: 1, outcome: { kind: "failed", words: "no map" } },
    ]);
    expect(notice).toContain("The board could not be loaded");
  });
});

describe("the replay page's notice of a replay that failed", () => {
  it("says why, with Try again where the page can try again", () => {
    const html = renderToStaticMarkup(
      <ReplayFailedNotice onRetry={ignore} words="The file is not a replay." />,
    );
    expect(roles(html)).toContain("alert");
    expect(textOf(html)).toContain("The replay could not be read");
    expect(textOf(html)).toContain("The file is not a replay.");
    expect(buttons(html).map((key) => key.name)).toEqual(["Try again"]);
  });

  it("offers no Try again where there is nothing to try again", () => {
    const html = renderToStaticMarkup(<ReplayFailedNotice words="The file is not a replay." />);
    expect(textOf(html)).toContain("The replay could not be read");
    expect(buttons(html)).toEqual([]);
  });
});

describe("the planner page's notices", () => {
  it("says there is no board, and why", () => {
    const html = renderToStaticMarkup(
      <PlannerNoBoardNotice words="the board's map did not load" />,
    );
    expect(roles(html)).toContain("alert");
    expect(textOf(html)).toContain("No board");
    expect(textOf(html)).toContain("the board's map did not load");
  });

  it("says what the planner could not do", () => {
    const html = renderToStaticMarkup(
      <PlannerErrorNotice words="The planner board could not be changed." />,
    );
    expect(roles(html)).toContain("alert");
    expect(textOf(html)).toContain("Planner error");
    expect(textOf(html)).toContain("The planner board could not be changed.");
  });
});
