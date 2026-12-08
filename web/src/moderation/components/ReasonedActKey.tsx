/**
 * A moderator's act that needs a reason before it goes through: a key that
 * opens a sheet, a reason for the record, and the key that does it.
 *
 * Hiding a map and closing a lobby both take this shape. The reason is kept
 * in the moderation log and never shown to the player.
 */

import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { VStack } from "@astryxdesign/core/Stack";
import { useState } from "react";
import {
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
} from "#/moderation/schemas.ts";
import { moderationFailure } from "#/moderation/moderation_failure.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";

export function ReasonedActKey({
  act,
  confirmLabel,
  description,
  isDestructive = false,
  label,
  size = "sm",
  title,
}: {
  /** Does the act with the reason given. A throw is shown in the sheet. */
  act: (reason: string) => Promise<unknown>;
  confirmLabel: string;
  description: string;
  isDestructive?: boolean;
  label: string;
  size?: "sm" | "md";
  title: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm(): Promise<void> {
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError("Give a reason; it is kept in the moderation log");
      return;
    }
    setError(null);
    try {
      await act(reason.trim());
      setIsOpen(false);
      setReason("");
    } catch (actError) {
      setError(moderationFailure(actError, `${title} failed`));
    }
  }

  return (
    <>
      <Button
        label={label}
        onClick={() => {
          setError(null);
          setIsOpen(true);
        }}
        size={size}
        variant="secondary"
      />
      <ModalSheet
        footer={
          <>
            <Button
              data-autofocus
              label="Cancel"
              onClick={() => setIsOpen(false)}
              variant="secondary"
            />
            <Button
              clickAction={handleConfirm}
              label={confirmLabel}
              variant={isDestructive ? "destructive" : "ink"}
            />
          </>
        }
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        purpose="form"
        title={title}
      >
        <VStack gap={3} padding={5}>
          <Text as="p" display="block" type="supporting">
            {description}
          </Text>
          <TextArea
            description="Kept in the moderation log. The player never sees it."
            label="Reason"
            onChange={(value) => {
              setError(null);
              setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
            }}
            rows={3}
            value={reason}
          />
          {error ? <ProblemBanner title={error} /> : null}
        </VStack>
      </ModalSheet>
    </>
  );
}
