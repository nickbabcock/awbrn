import { beforeEach, describe, expect, it } from "vitest";
import { canZoomWay, markZoomAsked, ZOOM_ASKED_MS, ZoomNews } from "./zoom_asks.ts";

const view = (scale: number, fitScale = 0.8) => ({ scale, fitScale, maxScale: 4 });

describe("which settled zooms are news", () => {
  let news: ZoomNews;
  beforeEach(() => {
    // An ask left over from another test is too old to count.
    markZoomAsked(-1e9);
    news = new ZoomNews();
    news.see(view(2.4), 1.25, 0);
  });

  it("says a zoom the viewer asked for, once it settles", () => {
    markZoomAsked(1000);
    news.see(view(2.8), 1.25, 1016);
    news.see(view(3.2), 1.25, 1300);
    expect(news.settle(3.2)).toBe(3.2);
  });

  it("does not say the board's own zoom", () => {
    news.see(view(3.2), 1.25, 1000);
    expect(news.settle(3.2)).toBeNull();
  });

  it("does not lend an answered ask to a later zoom", () => {
    markZoomAsked(1000);
    news.see(view(3.2), 1.25, 1016);
    expect(news.settle(3.2)).toBe(3.2);
    // The board lifts itself to a finger's size soon after.
    news.see(view(4), 1.25, 1600);
    expect(news.settle(4)).toBeNull();
  });

  it("forgets an ask the board never answered", () => {
    markZoomAsked(1000);
    news.see(view(3.2), 1.25, 1000 + ZOOM_ASKED_MS + 1);
    expect(news.settle(3.2)).toBeNull();
  });

  it("does not take a refit at a new pixel ratio for a zoom asked just before", () => {
    // Whole map, and before its scale moves the screen's density changes:
    // the board fits the map to the new canvas on its own.
    markZoomAsked(1000);
    news.see(view(0.75, 0.75), 1.5, 1100);
    expect(news.settle(0.75)).toBeNull();
  });

  it("drops an asked zoom still settling when the limits change under it", () => {
    markZoomAsked(1000);
    news.see(view(1.2), 1.25, 1016);
    news.see(view(0.8), 1.25, 1400);
    // The window is resized before the zoom held still.
    news.see(view(0.67, 0.67), 1.25, 1450);
    expect(news.settle(0.67)).toBeNull();
  });

  it("does not say the opening scale of the next board", () => {
    news.see(null, 1.25, 2000);
    markZoomAsked(2100);
    news.see(view(1.6), 1.25, 2116);
    expect(news.settle(1.6)).toBeNull();
  });
});

describe("which way the board can still zoom", () => {
  it("asks nothing past a limit, or of a wheel that does not turn", () => {
    expect(canZoomWay(view(4), 1)).toBe(false);
    expect(canZoomWay(view(4), -1)).toBe(true);
    expect(canZoomWay(view(0.8), -1)).toBe(false);
    expect(canZoomWay(view(0.8), 1)).toBe(true);
    expect(canZoomWay(view(2), 0)).toBe(false);
    expect(canZoomWay(null, -1)).toBe(true);
  });
});
