import { useCallback, useEffect, type ReactNode } from "react";
import { isField } from "#/canvas_courier/index.ts";
import { PlannerNoBoardNotice } from "#/components/FailureNotices.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import type { PlannerLuck } from "#/engine/worker_module.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import { LocalBoard, useAsk } from "#/matches/components/LocalBoard.tsx";
import { InkIconKey } from "#/matches/components/MatchFrame.tsx";
import { armyGround } from "#/ui/army.ts";
import { Button } from "#/ui/Button.tsx";
import { IconBack, IconRedo, IconUndo } from "#/ui/icons.tsx";
import { MenuRow } from "#/ui/ModalSheet.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { Select } from "#/ui/Select.tsx";
import { PlannerMissiles } from "./PlannerMissiles.tsx";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

type PlannerEdit = Parameters<GameRunner["editPlanner"]>[0];

/** The luck that planner attacks roll, by its label. */
const LUCK_OPTIONS: { label: string; value: PlannerLuck }[] = [
  { label: "Low luck", value: "low" },
  { label: "Average luck", value: "average" },
  { label: "High luck", value: "high" },
];

/** The visible HP a unit can be given, highest first. */
const HP_OPTIONS = Array.from({ length: 10 }, (_, index) => String(10 - index));

/**
 * A turn being planned, in the match's own frame. Every army is the player's:
 * the one to move stands on the near side.
 */
export function PlannerBoard({
  boardCount,
  failure,
  isAfterStrikes,
  luck,
  onAfterStrikes,
  onClose,
  onLuck,
  preview,
  runner,
  title,
}: {
  /** Counts the boards opened: each opens its view afresh. */
  boardCount: number;
  /** Why there is no board. */
  failure: string | null;
  /** Units show the HP the missiles leave them. */
  isAfterStrikes: boolean;
  luck: PlannerLuck;
  onAfterStrikes: (isOn: boolean) => void;
  /** Back to the setup. */
  onClose: () => void;
  onLuck: (luck: PlannerLuck) => void;
  /** Chooses the army whose missiles the board shows, where one has any. */
  preview: ReactNode;
  runner: GameRunner;
  title: string;
}) {
  const areaStrikes = useGameStore((state) => state.areaStrikes);
  const selection = useGameStore((state) => state.plannerSelection);
  const asks = useAsk();
  const { ask } = asks;
  const order = useCallback(
    (command: PlayerCommand) =>
      runner.plannerOrder(command).catch((cause: unknown) => {
        // The board is waiting on the order it gave: put it back, as a match
        // does when its host refuses one.
        void runner.rejectPendingCommand().catch((rejection: unknown) => {
          console.error("Error restoring the board after a refused order:", rejection);
        });
        throw cause;
      }),
    [runner],
  );
  const edit = useCallback(
    (change: PlannerEdit) =>
      ask(runner.editPlanner(change), "The planner board could not be changed."),
    [ask, runner],
  );
  // Undo and redo work anywhere on the page but in a text field, where they
  // edit the text.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (isField(event.target)) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      edit({ type: key === "y" || event.shiftKey ? "redo" : "undo" });
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [edit]);

  const canUndo = areaStrikes?.canUndo ?? false;
  const canRedo = areaStrikes?.canRedo ?? false;
  const undoKey = (
    <InkIconKey
      icon={IconUndo}
      isDisabled={!canUndo}
      label="Undo"
      onPress={() => edit({ type: "undo" })}
    />
  );

  /** What only a plan has: its luck, the unit in hand as it might be, and the missiles. */
  const tools = (
    <Stack gap="3">
      <Select
        label="Attack luck"
        onChange={(value) => {
          const option = LUCK_OPTIONS.find((item) => item.label === value);
          if (!option) return;
          onLuck(option.value);
          ask(runner.setPlannerLuck(option.value), "The planner luck could not be set.");
        }}
        options={LUCK_OPTIONS.map((item) => item.label)}
        size="sm"
        value={LUCK_OPTIONS.find((item) => item.value === luck)?.label ?? ""}
      />
      {selection ? (
        <HStack align="flex-end" gap="2">
          <div className={css({ display: "flex", flexDirection: "column" }, styles.fill)}>
            <Select
              label={`${selection.unitName}'s HP`}
              onChange={(value) =>
                edit({ type: "setHp", unitId: selection.unitId, hp: Number(value) })
              }
              options={HP_OPTIONS}
              size="sm"
              value={String(selection.hp)}
            />
          </div>
          <Button
            label="Remove"
            onClick={() => edit({ type: "delete", unitId: selection.unitId })}
            size="sm"
            variant="secondary"
          />
        </HStack>
      ) : null}
      {preview}
      <PlannerMissiles
        isAfterStrikes={isAfterStrikes}
        onAfterStrikes={(isOn) => {
          onAfterStrikes(isOn);
          ask(runner.setPlannerAfterStrikes(isOn), "The board could not show that view.");
        }}
      />
    </Stack>
  );

  const back = (
    <Button
      icon={<IconBack size={24} />}
      isIconOnly
      label="Back to the setup"
      onClick={onClose}
      variant="ghost"
      css={styles.back}
    />
  );
  return (
    <LocalBoard
      asks={asks}
      back={back}
      boardCount={boardCount}
      dockEnd={<div className={css(styles.undo)}>{undoKey}</div>}
      failure={failure ? <PlannerNoBoardNotice words={failure} /> : null}
      far={
        <div
          className={css(
            // A phone has these in its menu.
            { display: { base: "flex", _sideways: "none" }, flexDirection: "column" },
            armyGround,
            styles.side,
          )}
        >
          {tools}
        </div>
      }
      keys={
        <HStack gap="1.5">
          {undoKey}
          <InkIconKey
            icon={IconRedo}
            isDisabled={!canRedo}
            label="Redo"
            onPress={() => edit({ type: "redo" })}
          />
          <Button
            isDisabled={!canUndo && !canRedo}
            label="Reset"
            onClick={() => edit({ type: "reset" })}
            variant="secondary"
            css={css.raw(quietKey.outline, styles.fill)}
          />
        </HStack>
      }
      lost="Your file must be chosen and the board set up again."
      menu={(close) => (
        <>
          <div className={css(styles.menuTools)}>{tools}</div>
          <MenuRow
            icon={<IconRedo size={16} />}
            isDisabled={!canRedo}
            label="Redo"
            onClick={() => {
              close();
              edit({ type: "redo" });
            }}
          />
          <MenuRow
            icon={<IconUndo size={16} />}
            isDisabled={!canUndo && !canRedo}
            label="Undo everything"
            onClick={() => {
              close();
              edit({ type: "reset" });
            }}
          />
        </>
      )}
      onOrder={order}
      runner={runner}
      title={title}
    />
  );
}

const styles = {
  back: css.raw({
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: { base: "44px", _coarse: "44px" },
    paddingInline: "0",
    color: "inherit",
  }),
  fill: css.raw({ flexGrow: "1", minInlineSize: "0" }),
  side: css.raw({
    flexShrink: "1",
    minBlockSize: "0",
    marginBlockStart: "auto",
    overflowY: "auto",
  }),
  menuTools: css.raw({ display: "flex", flexDirection: "column", padding: "3" }),
  undo: css.raw({ display: "flex", flexDirection: "column", alignSelf: "center", flexShrink: "0" }),
};
