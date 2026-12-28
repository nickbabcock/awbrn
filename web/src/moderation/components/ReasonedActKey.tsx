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
import { useRef, useState, type ReactNode } from "react";
import {
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
} from "#/moderation/schemas.ts";
import { actRefusal, type ActRefusal, type ActSubject } from "#/moderation/moderation_failure.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconWarn } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";

export function ReasonedActKey({
  act,
  actName,
  cancelLabel = "Cancel",
  children,
  confirmLabel,
  description,
  isConfirmDisabled = false,
  isDestructive = false,
  keyName,
  label,
  note,
  onDone,
  onOpen,
  onReload,
  reloadLabel = "Reload player",
  size = "sm",
  subject,
  title,
  warning,
}: {
  /** Does the act with the reason given. A throw is shown in the sheet. */
  act: (reason: string) => Promise<unknown>;
  /** What went through, as in "the map was hidden", for when that is unknown. */
  actName: string;
  /** The safe key, which has focus when the sheet opens. */
  cancelLabel?: string;
  /** What the act asks for besides the reason, drawn above it. */
  children?: ReactNode;
  confirmLabel: string;
  description: string;
  /** Holds the act back, as when what was picked is already so. */
  isConfirmDisabled?: boolean;
  isDestructive?: boolean;
  /** The key's name for a screen reader, when its label leaves out the subject. */
  keyName?: string;
  label: string;
  /** Said last, just above the keys: what can still be done after. */
  note?: string;
  /** Runs once the act has gone through and the sheet has closed. */
  onDone?: () => void;
  /** Runs as the sheet opens, to start what `children` asks for afresh. */
  onOpen?: () => void;
  /**
   * Reads the subject again. Offered when the act is refused because the
   * subject or the viewer's standing changed since the screen was drawn.
   */
  onReload?: () => void;
  /** The key that runs `onReload`, named for what it reads again. */
  reloadLabel?: string;
  size?: "sm" | "md";
  /** What the act is done to, which picks the words for a refusal. */
  subject: ActSubject;
  title: string;
  /** What cannot be undone, said before the reason is asked for. */
  warning?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<ActRefusal | null>(null);
  // Counts each opening of the sheet. An act answers only the sheet that sent
  // it: one canceled and opened again is not closed or emptied by the old act.
  const opening = useRef(0);

  function open(): void {
    opening.current += 1;
    setError(null);
    onOpen?.();
    setIsOpen(true);
  }

  async function handleConfirm(): Promise<void> {
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError({
        title: "Give a reason; it is kept in the moderation log",
        description: "",
        needsReload: false,
        outcome: "unchanged",
      });
      return;
    }
    setError(null);
    const sentFrom = opening.current;
    try {
      await act(reason.trim());
      if (sentFrom !== opening.current) return;
      setIsOpen(false);
      setReason("");
      onDone?.();
    } catch (actError) {
      if (sentFrom !== opening.current) return;
      setError(actRefusal(actError, { act: actName, subject }));
    }
  }

  return (
    <>
      <Button aria-label={keyName} label={label} onClick={open} size={size} variant="secondary" />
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
              isDisabled={isConfirmDisabled}
              label={confirmLabel}
              variant={isDestructive ? "destructive" : "secondary"}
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
                error.needsReload && onReload ? (
                  <Button
                    label={reloadLabel}
                    onClick={() => {
                      setIsOpen(false);
                      onReload();
                    }}
                    size="sm"
                    variant="secondary"
                  />
                ) : undefined
              }
              description={error.description === "" ? undefined : error.description}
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
