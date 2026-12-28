import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  FlankReviewKeys,
  PhoneReviewBar,
  ReviewFoot,
  type LiveReviewModel,
  type ReviewModel,
} from "#/components/StepControls.tsx";
import type { ButtonProps } from "#/ui/Button.tsx";
import { REVIEW_BAR } from "#/matches/components/dock_settle.ts";
import { attr, button, buttons, landmark } from "../../test/markup.ts";

/** What each key drawn does when pressed, by its name. */
const presses = vi.hoisted(() => new Map<string, (event: unknown) => void>());
vi.mock("#/ui/Button.tsx", async (importOriginal) => {
  const { Button } = await importOriginal<typeof import("#/ui/Button.tsx")>();
  return {
    Button: (props: ButtonProps) => {
      presses.set(props.label, props.onClick as (event: unknown) => void);
      return <Button {...props} />;
    },
  };
});

const ignore = () => {};

/** A live match's review keys, at live or `index` actions in. */
function model(
  index: number | null,
  { exit = { isYourTurn: false, onExit: ignore }, ...rest }: Partial<LiveReviewModel> = {},
): LiveReviewModel {
  const total = 5;
  return {
    position: { index: index ?? total, total },
    isAtLatest: index === null,
    canStepBack: true,
    canStepForward: index !== null,
    canStepTurnBack: true,
    canStepTurnForward: index !== null,
    isBusy: false,
    onSeekStart: ignore,
    onStep: ignore,
    onTurnStep: ignore,
    onSeekLatest: ignore,
    onSeek: ignore,
    isSeeking: false,
    exit,
    ...rest,
  };
}

const foot = (review: ReviewModel) => renderToStaticMarkup(<ReviewFoot review={review} />);
const phoneBar = (review: LiveReviewModel) =>
  renderToStaticMarkup(<PhoneReviewBar review={review} />);
const STEP_KEYS = [
  "Go to the first turn",
  "Previous turn",
  "Previous action",
  "Next action",
  "Next turn",
];

describe("the keys on the far army's side", () => {
  const side = (review: LiveReviewModel) =>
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
    // Nor a step before there is anything to step back to.
    const opening = side(model(null, { canStepBack: false }));
    expect(buttons(opening).map((key) => key.name)).toEqual(["Whole map"]);

    const read = side(model(2));
    expect(buttons(read).map((key) => key.name)).toEqual([...steps, "Back to live", "Whole map"]);
    expect(read).toContain('type="range"');
    expect(attr(/<input\b[^>]*>/.exec(read)![0], "aria-valuetext")).toBe("2 of 5");
  });
});

it("steps by an action or a turn, back or on, as each key says", () => {
  const [onStep, onTurnStep] = [vi.fn(), vi.fn()];
  foot(model(2, { onStep, onTurnStep }));
  for (const name of STEP_KEYS.slice(1)) presses.get(name)!({ defaultPrevented: false });
  expect(onStep.mock.calls).toEqual([[-1], [1]]);
  expect(onTurnStep.mock.calls).toEqual([[-1], [1]]);
});

describe("the desktop exit", () => {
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
    expect(attr(/<input\b[^>]*>/.exec(html)![0], "aria-valuetext")).toBe("2 of 5");
  });

  it("says the turn that came while the viewer read", () => {
    const back = button(
      foot(model(2, { exit: { isYourTurn: true, onExit: ignore } })),
      "Your turn: back to live",
    );
    expect(back.text).toBe("Your turnLive");
  });
});

describe("an archive's last key", () => {
  it("goes to the end, where a live match's goes back to live", () => {
    const html = foot({ ...model(2), exit: undefined });
    expect(buttons(html).map((key) => key.name)).toEqual([...STEP_KEYS, "Go to the end"]);
    const atEnd = foot({ ...model(null), exit: undefined });
    expect(attr(button(atEnd, "Go to the end").tag, "aria-disabled")).toBe("true");
    expect(attr(/<input\b[^>]*>/.exec(atEnd)![0], "aria-valuetext")).toBe("End");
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
  it("keeps its wide Back to live key", () => {
    const html = phoneBar(model(2));
    expect(button(html, "Back to live").text).toBe("Back to live");
    expect(buttons(html).map((key) => key.name)).toEqual([
      "Previous turn",
      "Previous action",
      "Next action",
      "Next turn",
      "Back to live",
    ]);
  });

  it("puts the turn over Back to live", () => {
    const html = phoneBar(model(2, { exit: { isYourTurn: true, onExit: ignore } }));
    expect(button(html, "Your turn: back to live").text).toBe("Your turnBack to live");
  });
});
