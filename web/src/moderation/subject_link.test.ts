import { describe, expect, it } from "vitest";
import { MODERATION_PLAYER_QUERY_MAX_LENGTH } from "./schemas.ts";
import { parseLookup, parsePastedSubject } from "./subject_link.ts";

describe("parsePastedSubject", () => {
  it("reads a profile, a map and a match from a full link", () => {
    expect(parsePastedSubject("https://awbrn.example/players/u7Kq2abc")).toEqual({
      kind: "player",
      id: "u7Kq2abc",
    });
    expect(parsePastedSubject("https://awbrn.example/maps/300dqc954qeh")).toEqual({
      kind: "map",
      id: "300dqc954qeh",
    });
    expect(parsePastedSubject("http://localhost:5173/matches/7lded0p54tnnc")).toEqual({
      kind: "match",
      id: "7lded0p54tnnc",
    });
  });

  it("reads a link with no scheme, a bare path, a query, a hash and a trailing slash", () => {
    expect(parsePastedSubject("  awbrn.example/players/abc/  ")).toEqual({
      kind: "player",
      id: "abc",
    });
    expect(parsePastedSubject("localhost:5173/maps/abc")).toEqual({ kind: "map", id: "abc" });
    expect(parsePastedSubject("/matches/abc?turn=3#log")).toEqual({ kind: "match", id: "abc" });
    expect(parsePastedSubject("https://awbrn.example/maps/abc/edit")).toEqual({
      kind: "map",
      id: "abc",
    });
  });

  it("decodes an id written with escapes", () => {
    expect(parsePastedSubject("/players/a%20b")).toEqual({ kind: "player", id: "a b" });
  });

  it("looks up anything else as text", () => {
    for (const text of [
      "Player C",
      "u7Kq2SpamSite00000000000000000s1",
      "https://awbrn.example/maps/new",
      "https://awbrn.example/matches/new",
      "https://awbrn.example/players",
      "https://awbrn.example/players/abc/games",
      "https://awbrn.example/replays/abc",
      "/players/%E0%A4%A",
      "players/abc",
      "see /players/abc",
    ]) {
      expect(parsePastedSubject(text)).toEqual({ kind: "text", text });
    }
  });
});

describe("parseLookup", () => {
  it("reads a link longer than the search limit whole", () => {
    const id = "a".repeat(32);
    const link = `https://awbrn-preview-branch-name.example.workers.dev/players/${id}?from=discord`;
    expect(link.length).toBeGreaterThan(MODERATION_PLAYER_QUERY_MAX_LENGTH);
    expect(parseLookup(link)).toEqual({ kind: "player", id });
  });

  it("cuts text that is searched to the search limit", () => {
    const long = `${"x".repeat(MODERATION_PLAYER_QUERY_MAX_LENGTH)}yz`;
    expect(parseLookup(long)).toEqual({
      kind: "text",
      text: "x".repeat(MODERATION_PLAYER_QUERY_MAX_LENGTH),
    });
  });
});
