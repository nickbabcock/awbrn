import { createFileRoute } from "@tanstack/react-router";
import { serveMatchReplay } from "#/matches/replay_access.server.ts";

// The id is checked in the handler, not by a param parser: a parser that
// throws turns a malformed id into a server error instead of not found.
export const Route = createFileRoute("/replays/{$matchId}.json")({
  server: {
    handlers: {
      GET: ({ params, request }) => serveMatchReplay(request, params.matchId),
    },
  },
});
