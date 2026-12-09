import { describe, expect, it } from "vitest";
import {
  buildTurnDigest,
  parsePlayerClientMessage,
  PUSH_DIGEST_LIMIT,
  PUSH_DIGEST_NAME_MAX,
} from "./player_protocol.ts";
import { MAX_PUSH_PLAINTEXT_BYTES } from "./web_push.ts";

function waiting(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    matchId: `match${index}`,
    matchName: `Match ${index}`,
  }));
}

/** Whether a string holds half of a character that takes two UTF-16 units. */
function hasLoneSurrogate(value: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

describe("buildTurnDigest", () => {
  it("sends a player with one waiting match straight to it", () => {
    const digest = buildTurnDigest([{ matchId: "abc", matchName: "Sand Island" }]);

    expect(digest.title).toBe("Your move");
    expect(digest.body).toBe("Sand Island");
    expect(digest.url).toBe("/matches/abc");
    expect(digest.total).toBe(1);
  });

  it("sends a player with several to the list, because it cannot open them all", () => {
    const digest = buildTurnDigest(waiting(2));

    expect(digest.title).toBe("Your move in 2 matches");
    expect(digest.body).toBe("Match 0, Match 1");
    expect(digest.url).toBe("/my/matches");
  });

  it("names as many as it draws and counts the rest", () => {
    const digest = buildTurnDigest(waiting(PUSH_DIGEST_LIMIT + 2));

    expect(digest.total).toBe(PUSH_DIGEST_LIMIT + 2);
    expect(digest.body).toBe("Match 0, Match 1, Match 2 and 2 more");
    expect(digest.title).toBe(`Your move in ${PUSH_DIGEST_LIMIT + 2} matches`);
  });

  it("shortens a long name rather than send what will not fit", () => {
    const digest = buildTurnDigest([{ matchId: "abc", matchName: `${"a".repeat(200)} end` }]);

    expect(Array.from(digest.body)).toHaveLength(PUSH_DIGEST_NAME_MAX);
    expect(digest.body.endsWith("…")).toBe(true);
    expect(digest.body.startsWith("aaaa")).toBe(true);
  });

  it("leaves a name at the limit as it is, and never cuts a character in half", () => {
    const atLimit = "b".repeat(PUSH_DIGEST_NAME_MAX);
    expect(buildTurnDigest([{ matchId: "abc", matchName: atLimit }]).body).toBe(atLimit);

    // Every character here is two UTF-16 units, so a cut by length would split one.
    const body = buildTurnDigest([{ matchId: "abc", matchName: "🎖".repeat(500) }]).body;
    // Checked first, because a half character cannot even be reported cleanly.
    expect(hasLoneSurrogate(body)).toBe(false);
    expect(body).toBe(`${"🎖".repeat(PUSH_DIGEST_NAME_MAX - 1)}…`);
  });

  it("cuts between the characters a reader sees, not inside a joined emoji", () => {
    // A family is three people joined into one character, eight UTF-16 units.
    const family = "👨‍👩‍👧";
    const body = buildTurnDigest([{ matchId: "abc", matchName: family.repeat(40) }]).body;

    expect(body.endsWith(`${family}…`)).toBe(true);
    expect(body.slice(0, -1)).toBe(family.repeat((body.length - 1) / family.length));
  });

  it("fits in one push record whatever the matches are called", () => {
    // The widest names there are: control characters JSON writes six bytes
    // wide, characters four bytes wide in UTF-8, and very long ones.
    const names = [
      "\u0001".repeat(10_000),
      "🎖".repeat(10_000),
      '"'.repeat(1_000_000),
      // One character with ten thousand accents on it.
      `a${"\u0301".repeat(10_000)}`,
    ];
    for (const matchName of names) {
      // As many as a digest names, and more beyond them to count.
      const digest = buildTurnDigest([
        ...Array.from({ length: PUSH_DIGEST_LIMIT }, (_, index) => ({
          matchId: `m${index}`,
          matchName,
        })),
        ...waiting(97),
      ]);

      const bytes = new TextEncoder().encode(JSON.stringify(digest)).length;
      expect(bytes).toBeLessThanOrEqual(MAX_PUSH_PLAINTEXT_BYTES);
    }
  });
});

describe("parsePlayerClientMessage", () => {
  it("takes a visibility report", () => {
    expect(parsePlayerClientMessage({ type: "visibility", visible: false })).toEqual({
      type: "visibility",
      visible: false,
    });
  });

  it("refuses anything else a tab might send", () => {
    expect(parsePlayerClientMessage({ type: "visibility" })).toBeNull();
    expect(parsePlayerClientMessage({ type: "visibility", visible: "yes" })).toBeNull();
    expect(parsePlayerClientMessage({ type: "turnStarted" })).toBeNull();
    expect(parsePlayerClientMessage(null)).toBeNull();
    expect(parsePlayerClientMessage("visibility")).toBeNull();
  });
});
