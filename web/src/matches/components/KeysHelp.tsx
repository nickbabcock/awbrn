import { Kbd } from "@astryxdesign/core/Kbd";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect } from "react";
import { create } from "zustand";
import { isKeyedElsewhere } from "#/maps/editor/useEditorShortcuts.ts";
import { ModalSheet } from "#/ui/ModalSheet.tsx";

/** Which board's keys: a match or the planner, or a replay. */
export type KeysBoard = "play" | "replay";

/**
 * One line of the keys help: what it does, and the keys that do it. `join`
 * says how the keys go together: "or" for keys that do the same thing (the
 * default), "/" for a pair doing the line's two actions in turn, "to" for a
 * range, null to set them side by side. `after` follows the keys, for a
 * modifier held with keys named elsewhere.
 */
export interface KeysLine {
  action: string;
  keys: readonly string[];
  join?: "or" | "/" | "to" | null;
  after?: string;
}

const BOARD_VIEW: readonly KeysLine[] = [
  { action: "Zoom in / zoom out", keys: ["=", "-"], join: "/" },
  { action: "Leave the board / back to it", keys: ["tab", "shift+tab"], join: "/" },
  { action: "These keys", keys: ["?"] },
];

/** The keys each board answers, in the order a new player needs them. */
export const KEYS_LINES: Record<KeysBoard, readonly KeysLine[]> = {
  play: [
    {
      action: "Move the cursor (or W, A, S, D, or the number pad)",
      keys: ["up", "down", "left", "right"],
      join: null,
    },
    { action: "Next unit / previous unit", keys: ["e", "q"], join: "/" },
    { action: "Select, move, confirm", keys: ["enter", "space"] },
    { action: "Draw the route by hand, tile by tile", keys: ["shift"], after: "+ arrows" },
    { action: "Take back a step of the route", keys: ["backspace"] },
    { action: "Cancel", keys: ["escape"] },
    { action: "End the turn", keys: ["ctrl+enter"] },
    ...BOARD_VIEW,
  ],
  replay: [
    { action: "Next action / previous action", keys: ["right", "left"], join: "/" },
    { action: "Play, pause", keys: ["space"] },
    { action: "Watch as an army", keys: ["1", "8"], join: "to" },
    { action: "Watch every army", keys: ["0"] },
    { action: "Follow the army whose turn it is", keys: ["9"] },
    ...BOARD_VIEW,
  ],
};

/** Whether the keys help is open. One board is on screen at a time. */
const useKeysHelpStore = create<{ isOpen: boolean; setIsOpen: (isOpen: boolean) => void }>(
  (set) => ({ isOpen: false, setIsOpen: (isOpen) => set({ isOpen }) }),
);

/** Open the keys help, as the `?` key does. */
export function openKeysHelp() {
  useKeysHelpStore.getState().setIsOpen(true);
}

/**
 * The board's keys, opened by `?` from anywhere on the page but a field, or
 * by the board's keys button.
 */
export function KeysHelp({ board }: { board: KeysBoard }) {
  const isOpen = useKeysHelpStore((state) => state.isOpen);
  const setIsOpen = useKeysHelpStore((state) => state.setIsOpen);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "?" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.defaultPrevented || isKeyedElsewhere(event.target)) return;
      event.preventDefault();
      setIsOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      setIsOpen(false);
    };
  }, [setIsOpen]);

  return (
    <ModalSheet isOpen={isOpen} onOpenChange={setIsOpen} title="Keys">
      {/* The keys keep the width they need on one line, and the action beside
          them wraps in what is left: four arrows in a row read as the cursor's
          keys, and a key cut in half reads as some other key. */}
      <List density="compact" xstyle={styles.list}>
        {KEYS_LINES[board].map((line) => (
          <ListItem
            align="first-line"
            endContent={<LineKeys line={line} />}
            key={line.action}
            label={<Text type="body">{line.action}</Text>}
          />
        ))}
      </List>
    </ModalSheet>
  );
}

/** The keys of one line, on one line. */
function LineKeys({ line }: { line: KeysLine }) {
  return (
    <HStack align="center" as="span" gap={1}>
      {line.keys.map((keys, index) => (
        <HStack align="center" as="span" gap={1} key={keys}>
          {index > 0 && line.join !== null ? (
            <Text color="secondary" type="supporting" xstyle={styles.join}>
              {line.join ?? "or"}
            </Text>
          ) : null}
          <Kbd keys={keys} />
        </HStack>
      ))}
      {line.after ? (
        <Text color="secondary" type="supporting" xstyle={styles.join}>
          {line.after}
        </Text>
      ) : null}
    </HStack>
  );
}

const styles = stylex.create({
  list: {
    padding: spacingVars["--spacing-5"],
  },
  // A joining word is part of the keys: "+ arrows" broken over two lines
  // reads as two hints.
  join: {
    whiteSpace: "nowrap",
  },
});
