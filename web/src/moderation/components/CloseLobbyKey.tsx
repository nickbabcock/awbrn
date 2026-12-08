import { useQueryClient } from "@tanstack/react-query";
import { closeLobbyFn } from "#/matches/matches.functions.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { moderationKeys } from "#/moderation/moderation.keys.ts";

/**
 * Close the lobby, for a moderator. The players see the lobby closed and
 * nothing of the reason.
 *
 * On the lobby's own page the sheet needs no name. Where several lobbies are
 * listed, as in the moderation console, `name` puts it on the key and in the
 * sheet's title.
 */
export function CloseLobbyKey({
  matchId,
  name,
  onDone,
  onReload,
  size = "md",
}: {
  matchId: string;
  name?: string;
  onDone?: () => void;
  onReload?: () => void;
  size?: "sm" | "md";
}) {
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
      actName="the lobby closed"
      cancelLabel="Keep it open"
      confirmLabel="Close lobby"
      description="The lobby leaves the list, and nobody can join or start it. Its page shows it closed, under a fixed name."
      isDestructive
      keyName={name ? `Close lobby ${name}` : undefined}
      label={name ? "Close lobby…" : "Close lobby"}
      onDone={onDone}
      onReload={onReload}
      size={size}
      subject="lobby"
      title={name ? `Close the lobby ${name}?` : "Close the lobby"}
      warning="A closed lobby can't be reopened."
    />
  );
}
