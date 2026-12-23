import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { END_TURN_KEY } from "#/matches/components/dock_settle.ts";
import { EndTurnDialog, EndTurnKey } from "#/matches/components/EndTurn.tsx";
import { KeysHelp, openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import { TurnLog } from "#/matches/components/TurnLog.tsx";
import { attr, button, buttons, textOf } from "../../../test/markup.ts";

const ignore = () => {};

const { compactTouch } = vi.hoisted(() => ({ compactTouch: vi.fn(() => false) }));
vi.mock("#/ui/useCompactTouch.ts", () => ({ useCompactTouch: compactTouch }));

/** The end-turn question, open, on a phone or a desktop. */
function question(isPhone: boolean): string {
  compactTouch.mockReturnValue(isPhone);
  return renderToStaticMarkup(
    <EndTurnDialog
      isEnding={false}
      isOpen
      onConfirm={ignore}
      onOpenChange={ignore}
      residue="2 units and your CO power unused"
    />,
  );
}

/** The opening tag of the question's foot. */
const footOf = (html: string) =>
  /<(\w+)\b[^>]*>(?=<button\b[^>]*data-autofocus)/.exec(html)?.[0] ?? "";

describe("the end-turn question the dock asks", () => {
  it("says what is left, and that ending cannot be undone", () => {
    const words = textOf(question(false));
    expect(words).toContain("2 units and your CO power unused");
    expect(words).toContain("This cannot be undone.");
  });

  it("lays Keep playing across a phone's foot, under the thumb, first for the keyboard", () => {
    const phone = question(true);
    // Keep playing comes first, for the keyboard and the focus the question
    // opens on, and is drawn last, at the foot.
    expect(buttons(phone).map((key) => key.name)).toEqual(["Keep playing", "End turn"]);
    expect(attr(button(phone, "Keep playing").tag, "data-autofocus")).toBe("true");
    expect(attr(footOf(phone), "class")).not.toBe(attr(footOf(question(false)), "class"));
    expect(attr(button(phone, "Keep playing").tag, "class")).not.toBe(
      attr(button(question(false), "Keep playing").tag, "class"),
    );
  });
});

describe("the dock's End turn", () => {
  function endTurnKey(isDisabled: boolean) {
    const html = renderToStaticMarkup(
      <EndTurnKey
        factionCode="os"
        isDisabled={isDisabled}
        isLoading={false}
        isSpent
        onPress={ignore}
        size="dock"
      />,
    );
    return button(html, "End turn").tag;
  }

  it("is known to the guard, and marked when disabled, which refuses a press itself", () => {
    expect(attr(endTurnKey(false), END_TURN_KEY)).toBe("");
    expect(attr(endTurnKey(false), "aria-disabled")).toBeNull();
    expect(attr(endTurnKey(true), "aria-disabled")).toBe("true");
  });
});

describe("a log line picked while a step is answered", () => {
  it("is marked rather than disabled, so it keeps the focus", () => {
    const boundaries = [
      { day: 1, actingSlot: null },
      { day: 1, actingSlot: 0 },
      { day: 1, actingSlot: 0 },
    ];
    const props = {
      armies: [],
      boundaries,
      currentIndex: 2,
      onSeek: ignore,
      viewer: "watcher",
    } as const;
    const waiting = buttons(renderToStaticMarkup(<TurnLog {...props} isDisabled />));
    expect(waiting.length).toBeGreaterThan(0);
    for (const row of waiting) {
      expect(attr(row.tag, "aria-disabled")).toBe("true");
      expect(attr(row.tag, "disabled")).toBeNull();
    }
    for (const row of buttons(renderToStaticMarkup(<TurnLog {...props} />))) {
      expect(attr(row.tag, "aria-disabled")).toBeNull();
    }
  });
});

describe("keys help in a review", () => {
  it("writes the way back as Esc or End, in one casing", () => {
    openKeysHelp();
    const html = renderToStaticMarkup(<KeysHelp board="review" />);
    const line = /<li\b[^>]*>(?:(?!<\/li>)[\s\S])*Back to live(?:(?!<\/li>)[\s\S])*<\/li>/.exec(
      html,
    );
    expect(line).not.toBeNull();
    const words = textOf(line![0]);
    expect(words).toContain("Escor");
    expect(words).toContain("End");
    expect(words).not.toContain("END");
  });
});
