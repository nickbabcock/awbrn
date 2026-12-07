import { beforeEach, describe, expect, it } from "vitest";
import type { RestingScale } from "./board_motion.ts";
import { ZoomNews } from "./zoom_news.ts";

const rest = (scale: number, scaledBy: RestingScale["scaledBy"] = "viewer"): RestingScale => ({
  scale,
  scaledBy,
});

describe("which zooms are news", () => {
  let news: ZoomNews;
  beforeEach(() => {
    news = new ZoomNews();
    expect(news.see(rest(2.4, "board"))).toBeNull();
  });

  it("says a zoom of the viewer's once, where the camera rests", () => {
    expect(news.see(rest(3.2))).toBe(3.2);
    expect(news.see(rest(3.2))).toBeNull();
  });

  it("does not say the board's own zoom", () => {
    expect(news.see(rest(3.2, "board"))).toBeNull();
  });

  it("does not take the board's refit for the viewer's zoom before it", () => {
    expect(news.see(rest(3.2))).toBe(3.2);
    // The board lifts itself to a finger's size, or fits a new canvas.
    expect(news.see(rest(4, "board"))).toBeNull();
    // The viewer zooms back to where they were: news again.
    expect(news.see(rest(3.2))).toBe(3.2);
  });

  it("says nothing of a rest that keeps the scale", () => {
    expect(news.see(rest(2.4))).toBeNull();
  });

  it("does not say the opening scale of the next board", () => {
    expect(news.see(null)).toBeNull();
    expect(news.see(rest(1.6))).toBeNull();
  });
});
