import { describe, expect, it } from "vitest";
import { MAP_QUOTA, roomIn } from "./content_quotas.ts";

describe("roomIn", () => {
  const now = new Date(Date.UTC(2026, 0, 2));
  const writtenAgo = (ms: number) => new Date(now.getTime() - ms);
  const minute = 60_000;

  it("counts down from the oldest write turning a day old", () => {
    expect(roomIn(writtenAgo(minute), now)).toBe("in about 24 hours");
    expect(roomIn(writtenAgo(MAP_QUOTA.windowMs - 90 * minute), now)).toBe("in about 2 hours");
    expect(roomIn(writtenAgo(MAP_QUOTA.windowMs - 59 * minute), now)).toBe("in 59 minutes");
  });

  it("never says now while the write still counts", () => {
    expect(roomIn(writtenAgo(MAP_QUOTA.windowMs - 61 * minute), now)).toBe("in about an hour");
    expect(roomIn(writtenAgo(MAP_QUOTA.windowMs - 1000), now)).toBe("in a minute");
    expect(roomIn(null, now)).toBe("shortly");
  });
});
