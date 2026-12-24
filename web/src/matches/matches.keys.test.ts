import { describe, expect, it } from "vitest";
import { normalizeJoinSlug } from "./matches.keys";

describe("match query keys", () => {
  it("normalizes absent join slugs", () => {
    expect(normalizeJoinSlug(undefined)).toBeNull();
    expect(normalizeJoinSlug(null)).toBeNull();
    expect(normalizeJoinSlug("")).toBeNull();
  });
});
