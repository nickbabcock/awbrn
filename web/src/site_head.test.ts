import { describe, expect, it } from "vitest";
import { pageHead, pageTitle } from "./site_head.ts";

describe("pageTitle", () => {
  it("puts the page before the site", () => {
    expect(pageTitle("Maps")).toBe("Maps · AWBRN");
  });

  it("is the site alone for a page with no name", () => {
    expect(pageTitle()).toBe("AWBRN");
    expect(pageTitle("   ")).toBe("AWBRN");
    expect(pageTitle(null)).toBe("AWBRN");
  });
});

describe("pageHead", () => {
  it("gives the link preview the tab's title", () => {
    expect(pageHead("Match").meta).toEqual([
      { title: "Match · AWBRN" },
      { property: "og:title", content: "Match · AWBRN" },
    ]);
  });
});
