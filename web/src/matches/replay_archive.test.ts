import { describe, expect, it, vi } from "vitest";
import {
  fetchMatchReplayBytes,
  getMatchReplayResponse,
  isMatchReplayDownload,
  matchReplayFileName,
  matchReplayKey,
  matchReplayDownloadPath,
  matchReplayJoinSlug,
  matchReplayPath,
  matchReplaysExist,
  parseMatchReplay,
  uploadMatchReplay,
} from "./replay_archive";
import { defaultMatchClock, type UnseededMatchSetup } from "./schemas";

const setup = {
  matchId: "abc123def456g",
  mapId: "000000000001",
  revision: 1,
  map: {
    map_format: 1,
    width: 1,
    height: 1,
    terrain: [1],
    units: [],
    metadata: { name: "Test Map", author: "Test Author", player_count: 2 },
  },
  players: [],
  fogEnabled: false,
  startingFunds: 0,
  clock: defaultMatchClock,
  creatorUserId: "user-1",
} satisfies UnseededMatchSetup;

const rngSeed = "5e".repeat(16);

describe("match replay archive", () => {
  it("uploads a versioned replay under its public path", async () => {
    const put = vi.fn().mockResolvedValue(undefined);

    await uploadMatchReplay({ put } as unknown as R2Bucket, { ...setup, rngSeed }, [
      { command: "endTurn" },
    ]);

    expect(put).toHaveBeenCalledWith(
      "replays/abc123def456g.json",
      JSON.stringify({ version: 1, setup, actions: [{ command: "endTurn" }] }),
      {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      },
    );
  });

  it("leaves the match's secret seed out of the archive", async () => {
    const put = vi.fn().mockResolvedValue(undefined);

    await uploadMatchReplay({ put } as unknown as R2Bucket, { ...setup, rngSeed }, []);

    const [, body] = put.mock.calls[0] as [string, string];
    expect(body).not.toContain(rngSeed);
    expect(JSON.parse(body)).toEqual({ version: 1, setup, actions: [] });
  });

  /** A stored archive as R2 hands it back, with the year-long rule older uploads kept. */
  function storedReplay(body: string) {
    return {
      body,
      httpEtag: '"etag"',
      writeHttpMetadata(headers: Headers) {
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
      },
    };
  }

  it("serves an archive anyone may watch for a day, and stale while it is checked", async () => {
    const body = JSON.stringify({ version: 1, setup, actions: [] });
    const get = vi.fn().mockResolvedValue(storedReplay(body));

    const response = await getMatchReplayResponse({ get } as unknown as R2Bucket, setup.matchId, {
      audience: "public",
    });

    expect(matchReplayKey(setup.matchId)).toBe("replays/abc123def456g.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=86400, stale-while-revalidate=86400",
    );
    expect(response.headers.get("Vary")).toBeNull();
    expect(response.headers.get("ETag")).toBe('"etag"');
    expect(await response.text()).toBe(body);
  });

  it("keeps no copy of an archive that was served to one viewer", async () => {
    const body = JSON.stringify({ version: 1, setup, actions: [] });
    for (const options of [{ audience: "private" as const }, undefined]) {
      const get = vi.fn().mockResolvedValue(storedReplay(body));

      const response = await getMatchReplayResponse(
        { get } as unknown as R2Bucket,
        setup.matchId,
        options,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("Vary")).toBe("Cookie");
    }
  });

  it("returns not found, and keeps no copy of it, when no replay was uploaded", async () => {
    const get = vi.fn().mockResolvedValue(null);

    const response = await getMatchReplayResponse({ get } as unknown as R2Bucket, setup.matchId, {
      audience: "public",
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("parseMatchReplay", () => {
  it("accepts an archive the uploader wrote", () => {
    const replay = parseMatchReplay({ version: 1, setup, actions: [{ command: "endTurn" }] });

    expect(replay.version).toBe(1);
    expect(replay.setup.matchId).toBe(setup.matchId);
    expect(replay.actions).toHaveLength(1);
  });

  it("rejects a file that is not an AWBRN archive", () => {
    expect(() => parseMatchReplay({ version: 2, setup, actions: [] })).toThrow(
      /not a valid AWBRN archive/,
    );
    expect(() => parseMatchReplay({ version: 1, actions: [] })).toThrow(
      /not a valid AWBRN archive/,
    );
    expect(() => parseMatchReplay("nope")).toThrow(/not a valid AWBRN archive/);
  });
});

describe("fetchMatchReplayBytes", () => {
  it("hands the served bytes over untouched", async () => {
    const body = JSON.stringify({ version: 1, setup, actions: [] });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body));

    const bytes = await fetchMatchReplayBytes(
      setup.matchId,
      null,
      fetchImpl as unknown as typeof fetch,
    );

    expect(fetchImpl).toHaveBeenCalledWith(matchReplayPath(setup.matchId));
    expect(new TextDecoder().decode(bytes)).toBe(body);
  });

  it("carries the join slug a private match's page was opened with", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("{}"));

    await fetchMatchReplayBytes(setup.matchId, "slug-1", fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledWith("/replays/abc123def456g.json?join=slug-1");
  });

  it("says a match with no stored archive has none", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));

    await expect(
      fetchMatchReplayBytes(setup.matchId, null, fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow(/no stored replay/);
  });

  it("reports any other refusal with its status", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));

    await expect(
      fetchMatchReplayBytes(setup.matchId, null, fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow(/\(503\)/);
  });
});

describe("matchReplayPath", () => {
  it("points at the route that serves the archive", () => {
    expect(matchReplayPath("abc123def456g")).toBe("/replays/abc123def456g.json");
  });

  it("names the downloaded file after its match", () => {
    expect(matchReplayFileName("abc123def456g")).toBe("awbrn-replay-abc123def456g.json");
  });

  it("asks for the file to keep on its own path, so the two do not share a cache entry", () => {
    expect(matchReplayDownloadPath("abc123def456g")).toBe("/replays/abc123def456g.json?download=1");
    expect(isMatchReplayDownload(new URL("https://awbrn.test/replays/x.json?download=1"))).toBe(
      true,
    );
    expect(isMatchReplayDownload(new URL("https://awbrn.test/replays/x.json"))).toBe(false);
  });

  it("carries a join slug on both paths, encoded", () => {
    expect(matchReplayPath("abc123def456g", "a b&c")).toBe(
      "/replays/abc123def456g.json?join=a+b%26c",
    );
    expect(matchReplayDownloadPath("abc123def456g", "slug")).toBe(
      "/replays/abc123def456g.json?download=1&join=slug",
    );
    expect(matchReplayJoinSlug(new URL("https://awbrn.test/replays/x.json?join=slug"))).toBe(
      "slug",
    );
    expect(matchReplayJoinSlug(new URL("https://awbrn.test/replays/x.json?join="))).toBeNull();
    expect(matchReplayJoinSlug(new URL("https://awbrn.test/replays/x.json"))).toBeNull();
  });
});

describe("matchReplaysExist", () => {
  it("reports only the matches that have a stored archive", async () => {
    const head = vi.fn(async (key: string) => (key.includes("kept") ? {} : null));

    const stored = await matchReplaysExist({ head } as unknown as R2Bucket, ["kept", "missing"]);

    expect(stored).toEqual(new Set(["kept"]));
    expect(head).toHaveBeenCalledWith("replays/kept.json");
    expect(head).toHaveBeenCalledWith("replays/missing.json");
  });

  it("checks nothing when no match is named", async () => {
    const head = vi.fn();
    expect(await matchReplaysExist({ head } as unknown as R2Bucket, [])).toEqual(new Set());
    expect(head).not.toHaveBeenCalled();
  });
});
