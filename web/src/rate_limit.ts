import { env } from "cloudflare:workers";
import { UserFacingError } from "#/user_facing_error.ts";

const RETRY_AFTER_SECONDS = 60;

/** Throw a Response when the limit rejects; callers must catch and return it explicitly. */
export async function requireRateLimit(
  limiter: RateLimit,
  key: string,
  retryAfterSeconds = RETRY_AFTER_SECONDS,
): Promise<void> {
  const { success } = await limiter.limit({ key });
  if (success) return;

  throw new Response("Too Many Requests", {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds) },
  });
}

/**
 * The server function form. A Response thrown from a server function reaches
 * the client as the call's result rather than as an error, so a caller would
 * carry on as though the write had landed.
 */
export async function requireFnRateLimit(limiter: RateLimit, key: string): Promise<void> {
  const { success } = await limiter.limit({ key });
  if (!success) throw new UserFacingError("too many requests; try again in a minute");
}

/**
 * The network a request comes from, as a rate limit key.
 *
 * An IPv4 address is one key. An IPv6 address is keyed by its /64, because
 * one subscriber is handed at least a /64 and can pick any address in it, so
 * a key per address would give them as many keys as they like.
 *
 * The cost: every host on one IPv6 LAN (a campus or office network) shares a
 * key, as every host behind one IPv4 NAT already did.
 */
export function requestActorKey(request: Request, ipv6PrefixBits: Ipv6PrefixBits = 64): string {
  const address = request.headers.get("CF-Connecting-IP");
  return address ? networkKey(address, ipv6PrefixBits) : "ip:unknown";
}

/** The IPv6 prefix lengths a network key can be cut at. */
export type Ipv6PrefixBits = 48 | 56 | 64;

/**
 * The rate limit key of an address: the address for IPv4, and for IPv6 the
 * prefix it falls in (the /64 unless a wider one is asked for).
 */
export function networkKey(address: string, ipv6PrefixBits: Ipv6PrefixBits = 64): string {
  const trimmed = address.trim().toLowerCase();
  if (!trimmed.includes(":")) return `ip:${trimmed}`;

  const groups = parseIpv6(trimmed.split("%")[0]);
  if (!groups) return `ip:${trimmed}`;

  // An IPv4 client reached over IPv6 (::ffff:a.b.c.d) is still one IPv4 address.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `ip:${[groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".")}`;
  }

  const prefix = groups.slice(0, 4).map((group, index) => {
    const bitsLeft = ipv6PrefixBits - index * 16;
    const mask = bitsLeft >= 16 ? 0xffff : bitsLeft <= 0 ? 0 : (0xffff << (16 - bitsLeft)) & 0xffff;
    return (group & mask).toString(16);
  });
  return `ip6:${prefix.join(":")}::/${ipv6PrefixBits}`;
}

/** The eight 16-bit groups of an IPv6 address, or null when it does not parse. */
function parseIpv6(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;

  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const texts = part.split(":");
    for (const [index, text] of texts.entries()) {
      if (index === texts.length - 1 && text.includes(".")) {
        const octets = text.split(".");
        if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet))) return null;
        const [a, b, c, d] = octets.map(Number);
        if (![a, b, c, d].every((octet) => octet <= 255)) return null;
        groups.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-f]{1,4}$/.test(text)) {
        groups.push(Number.parseInt(text, 16));
      } else {
        return null;
      }
    }
    return groups;
  };

  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;

  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

export function rateLimitBindings() {
  return env;
}
