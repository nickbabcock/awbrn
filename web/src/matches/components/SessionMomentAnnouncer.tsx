import { memo } from "react";
import { useMomentAnnouncer } from "#/matches/components/BoardAnnouncer.tsx";
import { sessionMoment, sessionVoice } from "#/matches/components/session_moment.ts";
import type { MatchArmy } from "#/matches/match_armies.ts";
import type { MatchSession } from "#/matches/match_session.ts";
import { viewerType } from "#/matches/match_session_machine.ts";
import { momentSlice } from "#/matches/match_session_slices.ts";
import { useSession } from "#/matches/use_match_session.ts";

/**
 * Says where a reading of the past has got to, as the replay does; at live
 * it follows the match quietly ({@link sessionMoment}). It reads the session
 * itself, so the page around it does not render with each action.
 */
export const SessionMomentAnnouncer = memo(function SessionMomentAnnouncer({
  armies,
  matchSession,
  viewerSlot,
}: {
  armies: readonly MatchArmy[];
  matchSession: MatchSession;
  viewerSlot: number | null;
}) {
  const moment = useSession(matchSession, momentSlice);
  const viewer = useSession(matchSession, viewerType);
  const { position, isQuiet } = sessionMoment(moment);
  useMomentAnnouncer(position, sessionVoice(moment.log, armies, viewerSlot, viewer), isQuiet);
  return null;
});
