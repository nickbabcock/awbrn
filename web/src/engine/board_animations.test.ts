import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("keeps the choice on the device", async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    },
  });
  const first = await import("./board_animations.ts");
  expect([first.boardAnimates(false), first.boardAnimates(true)]).toEqual([true, false]);
  first.chooseAnimations(false);

  vi.resetModules();
  const next = await import("./board_animations.ts");
  expect(next.boardAnimates(false)).toBe(false);
});
