import { describe, expect, it } from "vitest";
import {
  linearTint,
  linearToSrgb,
  linearToSrgb8,
  premultiplyLinear,
  srgbToLinear,
  SRGB8_TO_LINEAR,
} from "./color.ts";

describe("sRGB and linear light", () => {
  it("round-trips every sRGB byte", () => {
    for (let i = 0; i < 256; i++) {
      expect(linearToSrgb8(SRGB8_TO_LINEAR[i])).toBe(i);
      expect(linearToSrgb(srgbToLinear(i / 255))).toBeCloseTo(i / 255, 12);
    }
  });

  it("meets at the curve's knee and ends", () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 12);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214041, 6);
    expect(srgbToLinear(0.04045)).toBeCloseTo(0.0031308, 7);
    expect(linearToSrgb(0.0031308)).toBeCloseTo(0.04045, 6);
  });
});

describe("linearTint", () => {
  it("packs linear bytes", () => {
    expect(linearTint(1, 1, 1)).toBe(0xffffff);
    expect(linearTint(0, 0, 0)).toBe(0);
    expect(linearTint(0.5, 1, 0)).toBe(0x37ff00);
    expect(linearTint(2, -1, 1)).toBe(0xff00ff);
  });
});

describe("premultiplyLinear", () => {
  it("keeps opaque texels, clears invisible ones and darkens in linear light", () => {
    const rgba8 = Uint8Array.from([200, 100, 0, 255, 200, 100, 50, 0, 255, 188, 0, 128]);
    const out = premultiplyLinear(rgba8);
    expect([...out.subarray(0, 4)]).toEqual([200, 100, 0, 255]);
    expect([...out.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
    const half = (c: number) => linearToSrgb8((srgbToLinear(c / 255) * 128) / 255);
    expect([...out.subarray(8)]).toEqual([half(255), half(188), 0, 128]);
    // Half alpha halves the light, which sRGB stores well above half the byte.
    expect(out[8]).toBe(188);
  });

  it("writes in place", () => {
    const rgba8 = Uint8Array.from([255, 255, 255, 64]);
    expect(premultiplyLinear(rgba8, rgba8)).toBe(rgba8);
    expect(rgba8[0]).toBe(linearToSrgb8(64 / 255));
  });
});
