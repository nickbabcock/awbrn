import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_DEPTH, nestsDeeperThan } from "./message_depth.ts";

/** An array inside an array, `depth` deep. */
function arrays(depth: number): unknown {
  let value: unknown = [];
  for (let n = 1; n < depth; n += 1) value = [value];
  return value;
}

/** An object inside an object, `depth` deep. */
function objects(depth: number): unknown {
  let value: unknown = {};
  for (let n = 1; n < depth; n += 1) value = { "": value };
  return value;
}

describe("how deep a message nests", () => {
  it("takes every order the engine reads", () => {
    const move = {
      type: "moveUnit",
      unit_id: 3,
      path: [
        { x: 1, y: 2 },
        { x: 1, y: 3 },
      ],
      action: { type: "attack", target: { x: 2, y: 3 } },
    };
    expect(nestsDeeperThan(move, MAX_MESSAGE_DEPTH)).toBe(false);
    expect(nestsDeeperThan({ type: "endTurn" }, MAX_MESSAGE_DEPTH)).toBe(false);
    expect(nestsDeeperThan("endTurn", MAX_MESSAGE_DEPTH)).toBe(false);
    expect(nestsDeeperThan(null, MAX_MESSAGE_DEPTH)).toBe(false);
  });

  it("counts arrays and objects alike, up to the limit and no further", () => {
    for (const nest of [arrays, objects]) {
      expect(nestsDeeperThan(nest(1), 1)).toBe(false);
      expect(nestsDeeperThan(nest(2), 1)).toBe(true);
      expect(nestsDeeperThan(nest(MAX_MESSAGE_DEPTH), MAX_MESSAGE_DEPTH)).toBe(false);
      expect(nestsDeeperThan(nest(MAX_MESSAGE_DEPTH + 1), MAX_MESSAGE_DEPTH)).toBe(true);
    }
    // The deepest branch counts, wherever it is.
    expect(nestsDeeperThan({ a: 1, b: [1, 2], c: { d: arrays(40) } }, MAX_MESSAGE_DEPTH)).toBe(
      true,
    );
  });

  it("measures a message nested past what recursion could follow", () => {
    expect(nestsDeeperThan(arrays(200_000), MAX_MESSAGE_DEPTH)).toBe(true);
    expect(nestsDeeperThan(objects(200_000), MAX_MESSAGE_DEPTH)).toBe(true);
  });
});
