import { useQueryClient } from "@tanstack/react-query";
import { closeLobbyFn } from "#/matches/matches.functions.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { moderationKeys } from "#/moderation/moderation.keys.ts";

/**
 * Close the lobby, for a moderator. The players see the lobby closed and
 * nothing of the reason.
 */
export function CloseLobbyKey({ matchId, size = "md" }: { matchId: string; size?: "sm" | "md" }) {
  const queryClient = useQueryClient();
  return (
    <ReasonedActKey
      act={async (reason) => {
        await closeLobbyFn({ data: { matchId, reason } });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: matchKeys.all }),
          queryClient.invalidateQueries({ queryKey: moderationKeys.all }),
        ]);
      }}
      confirmLabel="Close lobby"
      description="The lobby leaves the list, and nobody can join or start it. Its page shows it closed, under a fixed name."
      isDestructive
      label="Close lobby"
      size={size}
      title="Close the lobby"
    />
  );
}
