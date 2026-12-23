import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  FlankReviewKeys,
  PhoneReviewBar,
  ReviewFoot,
  type LiveExit,
  type ReviewModel,
} from "#/components/StepControls.tsx";
import { REVIEW_BAR } from "#/matches/components/dock_settle.ts";
import { attr, button, buttons, landmark, textOf } from "../../test/markup.ts";

const ignore = () => {};

/** A live match's review keys, at live or `index` actions in. */
function model(
  index: number | null,
  {
    exit = { isYourTurn: false, onExit: ignore },
    ...rest
  }: Partial<ReviewModel> & { exit?: LiveExit } = {},
): ReviewModel {
  const total = 5;
  return {
    position: { index: index ?? total, total },
    isAtLatest: index === null,
    canStepBack: true,
    canStepForward: index !== null,
    canStepTurnBack: true,
    canStepTurnForward: index !== null,
    latestLabel: "Live",
    isBusy: false,
    onSeekStart: ignore,
    onStep: ignore,
    onTurnStep: ignore,
    onSeekLatest: ignore,
    onSeek: ignore,
    isSeeking: false,
    hasLastKey: false,
    exit,
    ...rest,
  };
}

const foot = (review: ReviewModel) => renderToStaticMarkup(<ReviewFoot review={review} />);
const phoneBar = (review: ReviewModel) => renderToStaticMarkup(<PhoneReviewBar review={review} />);
const STEP_KEYS = [
  "Go to the first turn",
  "Previous turn",
  "Previous action",
  "Next action",
  "Next turn",
];

describe("the keys on the far army's side", () => {
  const side = (review: ReviewModel) =>
    renderToStaticMarkup(
      <FlankReviewKeys review={review}>
        <button type="button">Whole map</button>
      </FlankReviewKeys>,
    );

  it("add the scrubber and the way back only while a moment is read", () => {
    const steps = STEP_KEYS.slice(1);
    const live = side(model(null));
    expect(buttons(live).map((key) => key.name)).toEqual([...steps, "Whole map"]);
    expect(live).not.toContain('type="range"');

    const read = side(model(2));
    expect(buttons(read).map((key) => key.name)).toEqual([...steps, "Back to live", "Whole map"]);
    expect(read).toContain('type="range"');
    expect(textOf(read)).toContain("2");
  });
});

describe("the desktop exit", () => {
  it("is a badge that says Live at live, marked disabled, with the count's slot empty", () => {
    const html = foot(model(null));
    const live = button(html, "Live");
    expect(attr(live.tag, "aria-disabled")).toBe("true");
    // Drawn as the step keys beside it with nowhere to go are, and still a
    // stop for Tab with them: marked, not disabled.
    const forward = button(html, "Next action");
    expect(attr(forward.tag, "aria-disabled")).toBe("true");
    expect(attr(live.tag, "disabled")).toBeNull();
    expect(attr(forward.tag, "disabled")).toBeNull();
    expect(attr(live.tag, "tabindex")).toBe(attr(forward.tag, "tabindex"));
    expect(attr(live.tag, "aria-keyshortcuts")).toBeNull();
    expect(live.text).toBe("Live");
    expect(textOf(html)).not.toContain("/");
    // The separate text key is gone.
    expect(buttons(html).map((key) => key.name)).toEqual([...STEP_KEYS, "Live"]);
  });

  it("is the way back while reviewing, Escape's, at the end of the step row", () => {
    const html = foot(model(2));
    const back = button(html, "Back to live");
    expect(attr(back.tag, "aria-disabled")).toBeNull();
    expect(attr(back.tag, "aria-keyshortcuts")).toBe("Escape");
    expect(back.text).toBe("Live");
    // The last key of the row, before the scrubber.
    expect(buttons(html).map((key) => key.name)).toEqual([...STEP_KEYS, "Back to live"]);
    expect(html.indexOf(back.tag)).toBeLessThan(html.indexOf('type="range"'));
    expect(landmark(html, "group", "Step through the match")).toBeTruthy();
    expect(textOf(html)).toContain("2 / 5");
  });

  it("keeps the foot's keys, the scrubber and the count's slot as a reading opens", () => {
    const live = foot(model(null));
    const reading = foot(model(3));
    const names = (html: string) => buttons(html).map((key) => key.name);
    expect(names(reading)).toEqual(
      names(live).map((name) => (name === "Live" ? "Back to live" : name)),
    );
    for (const html of [live, reading]) {
      expect(html.match(/type="range"/g)).toHaveLength(1);
      // The count's slot holds its room, words or none.
      expect(html).toContain("--x-inlineSize:5ch");
    }
  });

  it("says the turn that came while the viewer read, lit", () => {
    const plain = button(foot(model(2)), "Back to live");
    const back = button(
      foot(model(2, { exit: { isYourTurn: true, onExit: ignore } })),
      "Your turn: back to live",
    );
    expect(back.text).toBe("Your turnLive");
    expect(attr(back.tag, "class")).not.toBe(attr(plain.tag, "class"));
    // At live the badge says Live alone.
    const live = foot(model(null, { exit: { isYourTurn: true, onExit: ignore } }));
    expect(button(live, "Live").text).toBe("Live");
  });
});

describe("the review keys while an answer is out", () => {
  it("stay live, the review's bar saying it is busy once", () => {
    const html = foot(model(2, { isBusy: true }));
    expect(attr(landmark(html, "section", "Review"), "aria-busy")).toBe("true");
    expect(attr(landmark(html, "section", "Review"), REVIEW_BAR)).toBe("");
    for (const name of ["Previous action", "Next action", "Next turn", "Back to live"]) {
      expect(attr(button(html, name).tag, "aria-disabled")).toBeNull();
    }
    expect(html.match(/aria-busy/g)).toHaveLength(1);
    expect(attr(landmark(foot(model(2)), "section", "Review"), "aria-busy")).toBeNull();
  });

  it("wait only with nothing to read with, marked rather than disabled", () => {
    const next = button(foot(model(2, { isOffline: true })), "Next action");
    expect(attr(next.tag, "aria-disabled")).toBe("true");
    expect(attr(next.tag, "disabled")).toBeNull();
  });
});

describe("the phone's review bar", () => {
  it("keeps its wide Back to live key, Next lit", () => {
    const html = phoneBar(model(2));
    expect(button(html, "Back to live").text).toBe("Back to live");
    const next = button(html, "Next action");
    const plain = button(html, "Previous action");
    expect(attr(next.tag, "class")).not.toBe(attr(plain.tag, "class"));
    expect(buttons(html).map((key) => key.name)).toEqual([
      "Previous turn",
      "Previous action",
      "Next action",
      "Next turn",
      "Back to live",
    ]);
  });

  it("puts the turn over Back to live, lit in Next's place", () => {
    const html = phoneBar(model(2, { exit: { isYourTurn: true, onExit: ignore } }));
    expect(button(html, "Your turn: back to live").text).toBe("Your turnBack to live");
    const next = button(html, "Next action");
    const plain = button(html, "Previous action");
    expect(attr(next.tag, "class")).toBe(attr(plain.tag, "class"));
  });

  it("is the review's bar, busy while an answer is out", () => {
    const bar = landmark(phoneBar(model(2, { isBusy: true })), "section", "Review");
    expect(attr(bar, REVIEW_BAR)).toBe("");
    expect(attr(bar, "aria-busy")).toBe("true");
  });
});
