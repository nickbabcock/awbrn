import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import * as stylex from "@stylexjs/stylex";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useActor } from "#/auth/useActor.ts";
import { voidMatchFn } from "#/matches/matches.functions.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { publicModerationReasonSchema, type ModerationMatchPlayers } from "#/moderation/schemas.ts";
import { formatShortDay } from "#/moderation/when.ts";
import { SheetFoot } from "#/ui/Sheet.tsx";

/** Works from the match's row alone, so it can void a match whose own page can't load. */
export function VoidMatch({ match }: { match: ModerationMatchPlayers }) {
  const actor = useActor();
  const queryClient = useQueryClient();
  const [publicReason, setPublicReason] = useState("");
  const statusRef = useRef<HTMLDivElement>(null);
  const mayVoid = match.startedAt !== null && (actor?.can({ match: ["void"] }) ?? false);
  if (match.void === null && !mayVoid) return null;

  const reread = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: matchKeys.all }),
      queryClient.invalidateQueries({ queryKey: moderationKeys.all }),
    ]);

  return (
    <SheetFoot>
      <div ref={statusRef} role="status" tabIndex={-1} {...stylex.props(styles.status)}>
        <Text as="p" display="block" type="supporting">
          {match.void
            ? `Voided ${formatShortDay(match.void.voidedAt)}, so it doesn't count. Reason for the players: ${match.void.publicReason}`
            : "A match that shouldn't count can be voided."}
        </Text>
      </div>
      {match.void ? null : (
        <ReasonedActKey
          act={async (reason) => {
            await voidMatchFn({ data: { matchId: match.matchId, publicReason, reason } });
            await reread();
          }}
          actName="the void"
          confirmLabel="Void match"
          description="It won't count for ratings or CO records. A rating it has already changed stays as it is."
          isConfirmDisabled={!publicModerationReasonSchema.safeParse(publicReason).success}
          isDestructive
          label="Void match…"
          // After the sheet has closed: until then nothing behind it takes focus.
          onDone={() => window.setTimeout(() => statusRef.current?.focus(), 0)}
          onOpen={() => setPublicReason("")}
          onReload={() => void reread()}
          reloadLabel="Reload match"
          subject="match"
          title="Void this match?"
          warning="A void can't be undone."
        >
          <TextInput
            description="3 to 200 characters. Saved with the match; its page doesn't show it yet."
            isRequired
            label="What the players are told"
            onChange={setPublicReason}
            value={publicReason}
            width="100%"
          />
        </ReasonedActKey>
      )}
    </SheetFoot>
  );
}

const styles = stylex.create({
  status: {
    minInlineSize: 0,
    outline: "none",
    overflowWrap: "anywhere",
  },
});
