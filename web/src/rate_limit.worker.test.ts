import { describe, expect, it } from "vitest";
import { networkKey, requestActorKey } from "./rate_limit.ts";

describe("networkKey", () => {
  it("keys an IPv4 address by itself", () => {
    expect(networkKey("203.0.113.9")).toBe("ip:203.0.113.9");
    expect(networkKey("203.0.113.10")).toBe("ip:203.0.113.10");
  });

  it("keys every address of an IPv6 /64 the same", () => {
    const keys = [
      "2001:db8:1:2::1",
      "2001:db8:1:2::ffff",
      "2001:0DB8:0001:0002:dead:beef:cafe:f00d",
      "2001:db8:1:2:0:0:0:0",
      "2001:db8:1:2::1%eth0",
    ].map((address) => networkKey(address));

    expect(new Set(keys)).toEqual(new Set(["ip6:2001:db8:1:2::/64"]));
  });

  it("keys neighboring /64s apart", () => {
    expect(networkKey("2001:db8:1:3::1")).toBe("ip6:2001:db8:1:3::/64");
    expect(networkKey("2001:db8::1")).toBe("ip6:2001:db8:0:0::/64");
    expect(networkKey("::1")).toBe("ip6:0:0:0:0::/64");
  });

  it("cuts IPv6 at a wider prefix when asked", () => {
    expect(networkKey("2001:db8:1:2ff::1", 56)).toBe("ip6:2001:db8:1:200::/56");
    expect(networkKey("2001:db8:1:200::1", 56)).toBe("ip6:2001:db8:1:200::/56");
    expect(networkKey("2001:db8:1:3ff::1", 56)).toBe("ip6:2001:db8:1:300::/56");
    expect(networkKey("2001:db8:1:ffff::1", 48)).toBe("ip6:2001:db8:1:0::/48");
    expect(networkKey("203.0.113.9", 56)).toBe("ip:203.0.113.9");
  });

  it("keys an IPv4 client reached over IPv6 as its IPv4 address", () => {
    expect(networkKey("::ffff:203.0.113.9")).toBe("ip:203.0.113.9");
    expect(networkKey("::ffff:cb00:7109")).toBe("ip:203.0.113.9");
  });

  it("keeps an address it cannot read as it is", () => {
    expect(networkKey("2001:db8::1::2")).toBe("ip:2001:db8::1::2");
    expect(networkKey("2001:db8:1:2:3")).toBe("ip:2001:db8:1:2:3");
    expect(networkKey("2001:db8:zz::1")).toBe("ip:2001:db8:zz::1");
  });
});

describe("requestActorKey", () => {
  it("reads the client address Cloudflare reports", () => {
    const request = new Request("https://example.com/", {
      headers: { "CF-Connecting-IP": "2001:db8:1:2::42" },
    });
    expect(requestActorKey(request)).toBe("ip6:2001:db8:1:2::/64");
  });

  it("shares one key among requests with no address", () => {
    expect(requestActorKey(new Request("https://example.com/"))).toBe("ip:unknown");
  });
});
