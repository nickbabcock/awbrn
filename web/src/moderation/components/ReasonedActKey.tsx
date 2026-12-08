/**
 * A moderator's act that needs a reason before it goes through: a key that
 * opens a sheet, a reason for the record, and the key that does it.
 *
 * Hiding a map and closing a lobby both take this shape. The reason is kept
 * in the moderation log and never shown to the player.
 */

import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { VStack } from "@astryxdesign/core/Stack";
import { useState, type ReactNode } from "react";
import {
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
} from "#/moderation/schemas.ts";
import { failureStatus, moderationFailure } from "#/moderation/moderation_failure.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconWarn } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";

export function ReasonedActKey({
  act,
  cancelLabel = "Cancel",
  children,
  confirmLabel,
  description,
  isDestructive = false,
  keyName,
  label,
  note,
  onDone,
  onReload,
  size = "sm",
  title,
  warning,
}: {
  /** Does the act with the reason given. A throw is shown in the sheet. */
  act: (reason: string) => Promise<unknown>;
  /** The safe key, which has focus when the sheet opens. */
  cancelLabel?: string;
  /** What the act asks for besides the reason, drawn above it. */
  children?: ReactNode;
  confirmLabel: string;
  description: string;
  isDestructive?: boolean;
  /** The key's name for a screen reader, when its label leaves out the subject. */
  keyName?: string;
  label: string;
  /** Said last, just above the keys: what can still be done after. */
  note?: string;
  /** Runs once the act has gone through and the sheet has closed. */
  onDone?: () => void;
  /**
   * Reads the subject again. Offered when the act is refused because the
   * subject or the viewer's standing changed since the screen was drawn.
   */
  onReload?: () => void;
  size?: "sm" | "md";
  title: string;
  /** What cannot be undone, said before the reason is asked for. */
  warning?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<{ title: string; isStale: boolean } | null>(null);

  async function handleConfirm(): Promise<void> {
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError({ title: "Give a reason; it is kept in the moderation log", isStale: false });
      return;
    }
    setError(null);
    try {
      await act(reason.trim());
      setIsOpen(false);
      setReason("");
      onDone?.();
    } catch (actError) {
      const status = failureStatus(actError);
      setError({
        title: moderationFailure(actError, `${title} failed`),
        isStale: status === 403 || status === 404 || status === 409,
      });
    }
  }

  return (
    <>
      <Button
        aria-label={keyName}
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
              label={cancelLabel}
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
          {children}
          {warning ? (
            <ProblemBanner icon={<Icon icon={IconWarn} />} status="warning" title={warning} />
          ) : null}
          <TextArea
            description="For the moderation log. Only staff see it."
            label="Your reason"
            onChange={(value) => {
              setError(null);
              setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
            }}
            rows={3}
            value={reason}
          />
          {error ? (
            <ProblemBanner
              action={
                error.isStale && onReload ? (
                  <Button
                    label="Reload"
                    onClick={() => {
                      setIsOpen(false);
                      onReload();
                    }}
                    size="sm"
                    variant="secondary"
                  />
                ) : undefined
              }
              description={error.isStale ? "Nothing was changed." : undefined}
              icon={<Icon icon={IconWarn} />}
              title={error.title}
            />
          ) : null}
          {note ? <Text type="supporting">{note}</Text> : null}
        </VStack>
      </ModalSheet>
    </>
  );
}
