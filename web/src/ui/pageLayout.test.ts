import { describe, expect, it } from "vitest";
import { PHONE_QUERY, SIDEWAYS_WIDE_PHONE_QUERY } from "#/ui/layout.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

type Size = readonly [width: number, height: number];

/** Whether a media query of widths, heights and orientations takes a window. */
function takes(query: string, [width, height]: Size): boolean {
  const sizes = { width, height };
  const holds = (condition: string) => {
    if (condition.startsWith("orientation:")) {
      return condition.endsWith("landscape") === width > height;
    }
    // `width <= 720px`, or `480px <= width <= 720px`, a pair at a time.
    const terms = condition.split(/\s*(<=|>=|<|>)\s*/);
    const value = (term: string) =>
      term === "width" || term === "height" ? sizes[term] : Number.parseFloat(term);
    return terms.every((term, at) => {
      if (at % 2 === 0) return true;
      const left = value(terms[at - 1]!);
      const right = value(terms[at + 1]!);
      return term === "<="
        ? left <= right
        : term === ">="
          ? left >= right
          : term === "<"
            ? left < right
            : left > right;
    });
  };
  return query
    .replace("@media ", "")
    .split(", ")
    .some((all) => all.split(" and ").every((each) => holds(each.slice(1, -1))));
}

const layoutOf = (size: Size) =>
  (["uprightPhoneMedia", "sidewaysPhoneMedia", "sidewaysWidePhoneMedia"] as const).filter((name) =>
    takes(pageLayout[name], size),
  );

describe("the phone's layouts", () => {
  it("takes a phone on its side, and a laptop at 200%, as sideways", () => {
    expect(layoutOf([568, 320])).toEqual(["sidewaysPhoneMedia"]);
    expect(layoutOf([667, 375])).toEqual(["sidewaysPhoneMedia"]);
    expect(layoutOf([720, 450])).toEqual(["sidewaysPhoneMedia"]);
    expect(layoutOf([844, 390])).toEqual(["sidewaysWidePhoneMedia"]);
  });

  it("takes any other window as narrow as a phone as upright", () => {
    expect(layoutOf([390, 844])).toEqual(["uprightPhoneMedia"]);
    expect(layoutOf([700, 600])).toEqual(["uprightPhoneMedia"]);
    // A laptop at 400%.
    expect(layoutOf([320, 256])).toEqual(["uprightPhoneMedia"]);
    expect(layoutOf([1440, 900])).toEqual([]);
  });

  it("leaves no phone width without a layout, and none with two", () => {
    for (let width = 300; width <= 760; width += 1) {
      for (const height of [250, 375, 479, 499, 500, 501, 720, 900]) {
        const isWide = width > 720;
        const isSideways = height < 500 && width > height;
        expect(layoutOf([width, height]), `${width}x${height}`).toHaveLength(
          isWide && !isSideways ? 0 : 1,
        );
      }
    }
  });

  it("reads the same in a script as in a stylesheet", () => {
    expect(`@media ${PHONE_QUERY}`).toBe(pageLayout.phoneMedia);
    expect(`@media ${SIDEWAYS_WIDE_PHONE_QUERY}`).toBe(pageLayout.sidewaysWidePhoneMedia);
  });
});
