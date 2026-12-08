import { describe, expect, it } from "vitest";
import { pushSubscriptionSchema } from "./schemas.ts";

/** A browser's subscription, as Chrome hands one out. */
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bE",
  p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  auth: "tBHItJI5svbpez7KI4CCXg",
  label: "Chrome on Linux",
};

describe("pushSubscriptionSchema", () => {
  it("takes a subscription a browser hands out", () => {
    expect(pushSubscriptionSchema.safeParse(subscription).success).toBe(true);
  });

  it("refuses an endpoint that is not on a push service", () => {
    for (const endpoint of [
      "https://victim.example/anything",
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com.victim.example/fcm/send/abc",
    ]) {
      expect(
        pushSubscriptionSchema.safeParse({ ...subscription, endpoint }).success,
        endpoint,
      ).toBe(false);
    }
  });

  it("refuses keys that are not the sizes a browser gives", () => {
    // A secret a byte short, a key a byte short, and a key without the
    // uncompressed point's leading 0x04.
    expect(
      pushSubscriptionSchema.safeParse({ ...subscription, auth: "tBHItJI5svbpez7KI4CC" }).success,
    ).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({
        ...subscription,
        p256dh: subscription.p256dh.slice(0, 84),
      }).success,
    ).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({
        ...subscription,
        p256dh: `A${subscription.p256dh.slice(1)}`,
      }).success,
    ).toBe(false);
  });
});
