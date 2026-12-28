import { Kbd } from "#/ui/Kbd.tsx";
import { useEffect } from "react";
import { create } from "zustand";
import { isKeyedElsewhere } from "#/canvas_courier/index.ts";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

/** Which board's keys: a match or the planner, a match being reviewed, or a replay. */
export type KeysBoard = "play" | "review" | "replay";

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
];

/** The keys each board answers, in the order a new player needs them. */
export const KEYS_LINES: Record<KeysBoard, readonly KeysLine[]> = {
  play: [
    { action: "Move the cursor", keys: ["up", "down", "left", "right"], join: null },
    { action: "Next unit / previous unit", keys: ["e", "q"], join: "/" },
    { action: "Select, move, confirm", keys: ["enter", "space"] },
    { action: "Draw the route by hand, tile by tile", keys: ["shift"], after: "+ arrows" },
    { action: "Take back a step of the route", keys: ["backspace"] },
    { action: "Cancel", keys: ["escape"] },
    { action: "Choose your CO power", keys: ["p"] },
    { action: "End the turn", keys: ["ctrl+enter"] },
    ...BOARD_VIEW,
  ],
  // The board under review takes no orders: the arrows that step through an
  // archive step through the match, and the way out is the way out of a layer.
  review: [
    { action: "Next action / previous action", keys: ["right", "left"], join: "/" },
    { action: "Back to live", keys: ["escape", "end"] },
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
      <KeysList board={board} />
    </ModalSheet>
  );
}

export function KeysList({ board }: { board: KeysBoard }) {
  // The keys keep the width they need on one line, and the action beside
  // them wraps in what is left: four arrows in a row read as the cursor's
  // keys, and a key cut in half reads as some other key.
  return (
    <ul className={css(styles.list)}>
      {KEYS_LINES[board].map((line) => (
        <li className={css(styles.line)} key={line.action}>
          <span className={css({ textStyle: "body" })}>{line.action}</span>
          <LineKeys line={line} />
        </li>
      ))}
    </ul>
  );
}

/** The keys of one line, on one line. */
function LineKeys({ line }: { line: KeysLine }) {
  return (
    <HStack align="center" gap="1" as="span">
      {line.keys.map((keys, index) => (
        <HStack align="center" gap="1" as="span" key={keys}>
          {index > 0 && line.join !== null ? (
            <span
              className={css({ textStyle: "supporting", color: "text.secondary" }, styles.join)}
            >
              {line.join ?? "or"}
            </span>
          ) : null}
          <Kbd keys={keys} />
        </HStack>
      ))}
      {line.after ? (
        <span className={css({ textStyle: "supporting", color: "text.secondary" }, styles.join)}>
          {line.after}
        </span>
      ) : null}
    </HStack>
  );
}

const styles = {
  list: css.raw({ padding: "5" }),
  line: css.raw({
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "2",
    paddingBlock: "1.5",
    paddingInline: "2",
  }),
  // A joining word is part of the keys: "+ arrows" broken over two lines
  // reads as two hints.
  join: css.raw({ whiteSpace: "nowrap" }),
};
