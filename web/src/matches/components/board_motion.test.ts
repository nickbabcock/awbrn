import { describe, expect, it } from "vitest";
import type { BoardView } from "#/wasm/awbrn_wasm.js";
import { isZooming, restingScale } from "./board_motion.ts";

const board = (motion?: BoardView["motion"]): BoardView =>
  ({ scale: 2.5, scaledBy: "viewer", ...(motion && { motion }) }) as BoardView;

describe("how the board's view moves", () => {
  it("puts the frame away only while the scale changes", () => {
    expect(isZooming(board({ zooming: true }))).toBe(true);
    // A slide or a drag moves the frame with the map.
    expect(isZooming(board({ zooming: false }))).toBe(false);
    expect(isZooming(board())).toBe(false);
    expect(isZooming(null)).toBe(false);
  });

  it("has a scale to say only once nothing moves the camera", () => {
    expect(restingScale(board())).toEqual({ scale: 2.5, scaledBy: "viewer" });
    // A pinch's fingers still on the board: a drag that zooms nothing yet.
    expect(restingScale(board({ zooming: false }))).toBeNull();
    expect(restingScale(board({ zooming: true }))).toBeNull();
    expect(restingScale(null)).toBeNull();
  });
});
