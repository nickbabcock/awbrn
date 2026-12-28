import { HStack } from "@astryxdesign/core/Stack";
import { TextInput } from "@astryxdesign/core/TextInput";
import * as stylex from "@stylexjs/stylex";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "#/auth/client.ts";
import { displayNameProblem, normalizeDisplayName } from "#/auth/display_name.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";

const RENAME_FAILED = "The rename didn't go through. Try again.";

/** Stands in for the profile's heading while a player renames. */
export function ProfileRename({ name, onDone }: { name: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function save(): Promise<void> {
    if (isSaving) return;
    const problem = displayNameProblem(value);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const next = normalizeDisplayName(value);
    if (next === name) {
      onDone();
      return;
    }

    setIsSaving(true);
    try {
      const result = await authClient.updateUser({ name: next });
      if (result.error) {
        setError(result.error.message || RENAME_FAILED);
        return;
      }
      // Names are drawn all over the site, so every read is out of date.
      await queryClient.invalidateQueries();
      await router.invalidate();
      onDone();
    } catch {
      setError(RENAME_FAILED);
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <HStack align="start" gap={2} wrap="wrap" xstyle={styles.row}>
      <TextInput
        autoComplete="nickname"
        hasAutoFocus
        hasSpellCheck={false}
        isDisabled={isSaving}
        isLabelHidden
        label="Name"
        onChange={(next) => {
          setValue(next);
          setError(null);
        }}
        onEnter={save}
        status={error ? { type: "error", message: error } : undefined}
        type="text"
        value={value}
        containerXstyle={styles.field}
      />
      <Button clickAction={save} isLoading={isSaving} label="Save" variant="primary" />
      <Button isDisabled={isSaving} label="Cancel" onClick={onDone} variant="ghost" />
    </HStack>
  );
}

const styles = stylex.create({
  // The field and its keys are drawn for ink, not for an army's color.
  row: {
    inlineSize: "460px",
    maxInlineSize: "100%",
    padding: "12px",
    backgroundColor: awbrnVars.ink900,
  },
  // On a phone the field takes the row, and the keys go below it.
  field: {
    flexGrow: 1,
    flexBasis: "220px",
    minInlineSize: 0,
    maxInlineSize: "280px",
  },
});
