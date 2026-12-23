import { spacingDefaults } from "@astryxdesign/core";
import { Button } from "#/ui/Button.tsx";
import { armyGround, SheetArmy } from "#/ui/armyGround.ts";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Icon } from "@astryxdesign/core/Icon";
import { VStack } from "@astryxdesign/core/Stack";
import {
  borderVars,
  colorVars,
  radiusVars,
  shadowVars,
  spacingVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { inputModality, scriptFocusOptions } from "#/canvas_courier/input_modality.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { IconClose } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { boardMenuLayout, menuRowMarker } from "./boardMenuLayout.stylex.ts";
import { placeBesideTile, type BoardTileBox } from "./tile_placement.ts";
import { useGameStore } from "#/engine/store.ts";
import { OPENING_SCALE, TILE_PX, tileCenterOnCanvas } from "#/matches/components/tile_anchor.ts";

export { menuRowMarker };
export type { BoardTileBox };

/**
 * How a menu the board opened is drawn, which follows the input that opened it
 * rather than the viewport alone. A mouse gets the menu where it clicked, the
 * way the source game puts its menu under the cursor. A finger gets a sheet at
 * the bottom edge, because a list under the thumb that opened it is a list you
 * cannot read, and because a sheet is the shape a phone already uses for a
 * choice.
 */
export type BoardMenuPresentation = "board" | "sheet";

/** The gap between the menu and the point it was opened from, and the frame. */
const BOARD_MENU_INSET = Number.parseFloat(spacingDefaults["--spacing-2"]);
const BOARD_MENU_CURSOR_OFFSET = Number.parseFloat(spacingDefaults["--spacing-3"]);

/** A distance in surface pixels, or one worked out from a tile's width there. */
export type AnchorClearance = number | ((tilePx: number) => number);

export interface BoardMenuShellProps {
  /** Where the board was pressed, in surface pixels. Null when no pointer opened it. */
  anchor: { x: number; y: number } | null;
  /**
   * The tile the menu is about. The menu then stands by the tile's middle as
   * the board's view has it now, following a drag, a zoom or a pan, and
   * `anchor` only stands in until the board reports a view.
   */
  anchorTile?: { x: number; y: number } | null | undefined;
  /**
   * How far the menu stays from the anchor on the side it opens, so a menu
   * about a tile leaves the whole tile in view: a distance, or one worked out
   * from a tile's width as the board draws it. Defaults to a cursor's width.
   */
  anchorClearance?: AnchorClearance;
  /**
   * The sheet only: false while it leaves, so its exit plays. The parent keeps
   * it mounted that long (`useLeaving`). The other shapes cut and ignore it.
   */
  isOpen?: boolean;
  /** Names the menu for assistive technology. */
  label: string;
  /**
   * The board menu only: false to open without lighting an order, so the
   * keyboard stays on the board until the player reaches for the menu.
   */
  opensWithCaret?: boolean;
  onDismiss: () => void;
  /**
   * The board menu only: a press outside it, when that means something other
   * than `onDismiss`. Defaults to `onDismiss`.
   */
  onPressOutside?: () => void;
  /** Hands the keyboard back to the board once the menu has closed. */
  onRestoreFocus: () => void;
  presentation: BoardMenuPresentation;
  /**
   * What the sheet offers at the bottom edge, when the default way out is not
   * the only command that belongs in thumb reach. A menu that asks a question
   * answers it here, because a second Cancel below the answers is the sheet
   * disagreeing with itself. The node carries its own padding and rules: a
   * footer that follows an empty body needs no divider of its own.
   */
  footer?: ReactNode;
  /**
   * How wide the board-anchored menu is drawn. It sits over the tile the player
   * is deciding about, so each menu asks for the width its own content needs
   * rather than sharing one.
   */
  inlineSize?: string;
  /** The least it is drawn at, where `inlineSize` lets its content decide. */
  minInlineSize?: string;
  /** The most it is drawn at, where `inlineSize` lets its content decide. */
  maxInlineSize?: string;
  /**
   * The menu's contents. `spriteScale` is the only thing that differs between a
   * menu read at arm's length with a mouse and one pressed with a thumb.
   * `takesCursor` says whether the first order should be lit when it opens, and
   * `isSheet` says whether Astryx owns the scroll area.
   */
  children: (context: { isSheet: boolean; spriteScale: 1 | 2; takesCursor: boolean }) => ReactNode;
}

/**
 * The shell every menu the board opens shares: where it sits, how it is
 * dismissed, and how it is walked with a keyboard.
 *
 * Both the production menu and the destination menu are the same object in the
 * source game — a small window the board opened, over the tile it belongs to —
 * so they are one component here, differing only in what they list.
 */
export function BoardMenuShell(props: BoardMenuShellProps) {
  return props.presentation === "sheet" ? (
    <MenuSheet {...props} />
  ) : (
    <BoardAnchoredMenu {...props} />
  );
}

/**
 * The menu drawn on the battlefield, beside the tile it belongs to.
 *
 * It is a board panel that takes a keyboard and a press: the frame and the
 * placement are the panel's, and what is added here is the way out of it.
 */
function BoardAnchoredMenu({
  anchor,
  anchorClearance,
  anchorTile,
  children,
  inlineSize,
  label,
  maxInlineSize,
  minInlineSize,
  onDismiss,
  onPressOutside = onDismiss,
  onRestoreFocus,
  opensWithCaret = true,
}: BoardMenuShellProps) {
  const menuRef = useRef<HTMLElement>(null);

  // A press anywhere else closes the menu. Presses on the board already reach
  // the engine, which answers with its own decision about what is selected.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        onPressOutside();
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [onPressOutside]);

  return (
    <BoardAnchoredPanel
      anchor={anchor}
      anchorClearance={anchorClearance}
      anchorTile={anchorTile}
      inlineSize={inlineSize}
      label={label}
      maxInlineSize={maxInlineSize}
      minInlineSize={minInlineSize}
      ref={menuRef}
      role="dialog"
      xstyle={styles.anchoredMenu}
    >
      <MenuKeyboardScope
        onDismiss={onDismiss}
        onRestoreFocus={onRestoreFocus}
        opensWithCaret={opensWithCaret}
        takesCursor
      >
        {children({ isSheet: false, spriteScale: 1, takesCursor: true })}
      </MenuKeyboardScope>
    </BoardAnchoredPanel>
  );
}

export interface BoardAnchoredPanelProps {
  /** Where on the board the panel belongs, in surface pixels. */
  anchor: { x: number; y: number } | null;
  /**
   * The tile the panel reports on. When given, the panel stands a tile clear
   * of it, on the side with more board, and `anchor` is not used.
   */
  target?: BoardTileBox | null;
  /** The tile the panel is about, followed through the board's view. */
  anchorTile?: { x: number; y: number } | null | undefined;
  /** How far the panel stays from the anchor on the side it opens. */
  anchorClearance?: AnchorClearance;
  children: ReactNode;
  inlineSize?: string;
  /** The least it is drawn at, where `inlineSize` lets its content decide. */
  minInlineSize?: string;
  /** The most it is drawn at, where `inlineSize` lets its content decide. */
  maxInlineSize?: string;
  /** Names the panel for assistive technology. */
  label?: string;
  ref?: RefObject<HTMLElement | null>;
  /** What the panel is. A panel that only reports something is nothing. */
  role?: string;
  xstyle?: StyleXStyles;
}

/**
 * The window the board opens beside a tile: the frame, and where it sits.
 *
 * It positions itself inside the element it is rendered into — the board frame,
 * which must be a positioned box. Living inside the board rather than over the
 * page is what makes it behave like a window the game itself opened: it travels
 * with the board, it never covers the roster, and it cannot be stranded off
 * screen.
 *
 * The menu is one thing drawn this way and the attack forecast is another, so
 * the frame is its own component. What is inside it decides whether it takes a
 * keyboard, a press, or neither.
 */
export function BoardAnchoredPanel({
  anchor,
  anchorClearance = BOARD_MENU_CURSOR_OFFSET,
  anchorTile,
  children,
  inlineSize,
  label,
  maxInlineSize,
  minInlineSize,
  ref,
  role,
  target,
  xstyle,
}: BoardAnchoredPanelProps) {
  const fallbackRef = useRef<HTMLElement>(null);
  const panelRef = ref ?? fallbackRef;
  const [isPlaced, setPlaced] = useState(false);
  const isPlacedRef = useRef(false);
  // While the anchor holds, so does the top edge: rows that change under the
  // pointer (orders to an armed Unload and back) must not move the menu.
  const held = useRef<{ x: number; y: number; top: number } | null>(null);
  // Held by value, so a target that is the same tile does not place again.
  const tile = useStableTile(target ?? null);
  const tileX = anchorTile?.x;
  const tileY = anchorTile?.y;

  // Placement runs before paint, so the panel is never seen at the raw press
  // point and then moved.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    // The panel positions itself inside the element it was rendered into, which
    // is the board frame. Reading it from the DOM rather than from a ref keeps
    // the placement correct on the very first commit, before a parent ref has
    // been attached.
    const surface = panel?.parentElement;
    if (!panel || !surface) return;

    // A panel about a tile reads the board's view when it places itself, not
    // from a render: the view changes every frame of a drag or a zoom, and
    // the page under the panel has no reason to draw again for it.
    const resolve = () => {
      const view = tileX === undefined ? null : useGameStore.getState().boardView;
      const point =
        view && tileX !== undefined && tileY !== undefined
          ? tileCenterOnCanvas(view, { x: tileX, y: tileY })
          : anchor;
      const clearance =
        typeof anchorClearance === "number"
          ? anchorClearance
          : anchorClearance(TILE_PX * (view?.scale ?? OPENING_SCALE));
      return { point, clearance };
    };

    const place = () => {
      const { point, clearance } = resolve();
      const bounds = surface.getBoundingClientRect();
      const panelBounds = panel.getBoundingClientRect();
      const heldTop =
        point && held.current?.x === point.x && held.current.y === point.y
          ? held.current.top
          : undefined;
      const next = tile
        ? placeBesideTile(tile, bounds, panelBounds, BOARD_MENU_INSET)
        : placeOnBoard(point, bounds, panelBounds, clearance, heldTop);
      held.current = point && !tile ? { x: point.x, y: point.y, top: next.top } : null;
      // Written straight onto the panel, in the frame the view changed in: a
      // render would land a frame late, and the menu would trail its tile.
      // Writing the same values again changes nothing the observer sees, so
      // the two do not feed each other.
      panel.style.insetBlockStart = `${next.top}px`;
      panel.style.insetInlineStart = `${next.left}px`;
      panel.style.maxBlockSize = `${next.maxHeight}px`;
      if (!isPlacedRef.current) {
        isPlacedRef.current = true;
        setPlaced(true);
      }
    };

    place();
    const observer = new ResizeObserver(place);
    observer.observe(surface);
    observer.observe(panel);
    const unsubscribe =
      tileX === undefined
        ? undefined
        : useGameStore.subscribe((state, previous) => {
            if (state.boardView !== previous.boardView) place();
          });

    return () => {
      observer.disconnect();
      unsubscribe?.();
    };
  }, [anchor, anchorClearance, panelRef, tile, tileX, tileY]);

  return (
    <VStack
      aria-label={label}
      gap={0}
      role={role}
      // The panel is measured at its natural size on the first pass, so it is
      // held out of view until the frame it must fit inside is known.
      ref={panelRef}
      xstyle={[
        styles.boardMenu,
        xstyle,
        inlineSize ? styles.panelInlineSize(inlineSize) : null,
        minInlineSize ? styles.panelMinInlineSize(minInlineSize) : null,
        maxInlineSize ? styles.panelMaxInlineSize(maxInlineSize) : null,
        isPlaced ? null : styles.panelUnplaced,
      ]}
    >
      {children}
    </VStack>
  );
}

/**
 * The menu as a sheet on the bottom edge, for the hand that opened it.
 *
 * Every command sits inside thumb reach, the backdrop dims the board rather
 * than leaving two live surfaces, and the sheet keeps the phone's own dismissal
 * habits: press outside, press Cancel, or send Escape from a keyboard.
 */
function MenuSheet({
  children,
  footer,
  isOpen = true,
  label,
  onDismiss,
  onRestoreFocus,
}: BoardMenuShellProps) {
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) onDismiss();
    },
    [onDismiss],
  );
  // The grip stands on the head's color.
  const army = use(SheetArmy);

  return (
    <BottomSheet
      height="capped"
      isOpen={isOpen}
      label={label}
      onOpenChange={handleOpenChange}
      purpose="info"
      xstyle={[
        styles.sheet,
        army !== null && armyGround.panel(army),
        overlayMotion.sheet,
        !isOpen && overlayMotion.sheetLeaving,
      ]}
      padding={0}
    >
      <MenuKeyboardScope
        close={
          <Button
            icon={<Icon icon={IconClose} />}
            isIconOnly
            label="Close"
            onClick={onDismiss}
            variant="ghost"
            xstyle={[styles.sheetClose, army !== null && styles.sheetCloseOnArmy]}
          />
        }
        footer={footer}
        onDismiss={onDismiss}
        onRestoreFocus={onRestoreFocus}
        takesCursor={false}
      >
        {children({ isSheet: true, spriteScale: 2, takesCursor: false })}
      </MenuKeyboardScope>
    </BottomSheet>
  );
}

/**
 * Walking the orders, leaving them, and giving the board its keyboard back.
 *
 * A board menu takes the cursor when it opens, the way the game's own menu
 * does, so the first order is one key away for anyone not using a pointer. A
 * sheet does not: a finger did not ask for a selection, and a pre-lit row reads
 * as one. Either way the board is a keyboard surface of its own, so it gets the
 * cursor back when the menu closes without handing focus elsewhere.
 */
function MenuKeyboardScope({
  children,
  close,
  footer,
  onDismiss,
  onRestoreFocus,
  opensWithCaret = true,
  takesCursor,
}: {
  children: ReactNode;
  /** A sheet's way out, on its header's trailing end. */
  close?: ReactNode;
  footer?: ReactNode;
  onDismiss: () => void;
  onRestoreFocus: () => void;
  opensWithCaret?: boolean;
  takesCursor: boolean;
}) {
  const listRef = useRef<HTMLElement>(null);
  // A sheet the keyboard opened gives the keyboard its first order, as the
  // board's menu does; one a finger opened lights none.
  const [isKeyed] = useState(() => !takesCursor && inputModality() === "keyboard");

  const restoreFocus = useEffectEvent(onRestoreFocus);
  useEffect(() => {
    if ((takesCursor && opensWithCaret) || isKeyed) {
      focusPreferredOrder(listRef.current);
    }

    return () => {
      if (document.activeElement === null || document.activeElement === document.body) {
        restoreFocus();
      }
    };
    // Only the menu's opening places the keyboard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onDismiss();
        return;
      }

      walkOrders(event, listRef.current);
    },
    [onDismiss],
  );

  if (!takesCursor) {
    return (
      <VStack
        data-autofocus={isKeyed ? undefined : true}
        gap={0}
        onKeyDown={handleKeyDown}
        onKeyDownCapture={ignoreHeldCommit}
        tabIndex={-1}
        xstyle={styles.sheetBody}
      >
        {close}
        <VStack gap={0} ref={listRef} xstyle={styles.scope}>
          {children}
        </VStack>
        {footer}
      </VStack>
    );
  }

  return (
    <VStack
      gap={0}
      onKeyDown={handleKeyDown}
      onKeyDownCapture={ignoreHeldCommit}
      ref={listRef}
      xstyle={styles.scope}
    >
      {children}
    </VStack>
  );
}

/**
 * Walk the orders under `root` with the arrows, Home and End: right and down
 * onward, left and up back, round from either end. Every arrow walks, because
 * a list of keys laid out in a row and a column has no second axis worth
 * learning. Returns whether the key was one of these.
 */
export function walkOrders(event: KeyboardEvent<HTMLElement>, root: HTMLElement | null): boolean {
  const step =
    event.key === "ArrowDown" || event.key === "ArrowRight"
      ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft"
        ? -1
        : 0;
  if (step === 0 && event.key !== "Home" && event.key !== "End") return false;

  const buttons = Array.from(
    root?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [],
  );
  if (buttons.length === 0) return false;

  event.preventDefault();
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? buttons.length - 1
        : current === -1
          ? step > 0
            ? 0
            : buttons.length - 1
          : (current + step + buttons.length) % buttons.length;
  buttons[next]?.focus();
  return true;
}

/**
 * Commit only on a fresh press. A key held down on the board repeats into the
 * menu it opened, and Enter held to pick a destination would otherwise go on
 * to give whatever order the menu opened on.
 */
export function ignoreHeldCommit(event: KeyboardEvent<HTMLElement>) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
  }
}

/**
 * Light the order the menu opened on.
 *
 * A menu may nominate one — a drag released on an enemy opens on Fire, because
 * the player has already said what they meant. Otherwise the first order takes
 * the cursor.
 */
export function focusPreferredOrder(root: HTMLElement | null) {
  const preferred = root?.querySelector<HTMLButtonElement>(
    "button[data-preselected]:not(:disabled)",
  );
  // A menu a click opened lights its order without the keyboard's ring, and
  // so hands the board back without one.
  (preferred ?? root?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus(
    scriptFocusOptions(),
  );
}

/** Where the menu sits so that it clears the press and stays inside the board. */
function placeOnBoard(
  anchor: { x: number; y: number } | null,
  surface: DOMRect,
  menu: DOMRect,
  clearance: number,
  heldTop?: number,
): { left: number; maxHeight: number; top: number } {
  const maxHeight = Math.max(surface.height - BOARD_MENU_INSET * 2, 0);
  const height = Math.min(menu.height, maxHeight);
  const limitLeft = Math.max(surface.width - menu.width - BOARD_MENU_INSET, BOARD_MENU_INSET);
  const limitTop = Math.max(surface.height - height - BOARD_MENU_INSET, BOARD_MENU_INSET);

  if (!anchor) {
    return {
      left: Math.max((surface.width - menu.width) / 2, BOARD_MENU_INSET),
      maxHeight,
      top: Math.max((surface.height - height) / 2, BOARD_MENU_INSET),
    };
  }

  // The menu opens away from the press, and folds back across it only when the
  // board runs out on that side, so the tile stays visible either way. A tile
  // the camera has since moved out of view leaves the menu at the board's edge.
  const preferredLeft = anchor.x + clearance;
  const left = Math.min(
    preferredLeft > limitLeft
      ? Math.max(anchor.x - clearance - menu.width, BOARD_MENU_INSET)
      : Math.max(preferredLeft, BOARD_MENU_INSET),
    limitLeft,
  );
  const preferredTop = heldTop ?? anchor.y - height / 2;

  return {
    left,
    maxHeight,
    top: Math.min(Math.max(preferredTop, BOARD_MENU_INSET), limitTop),
  };
}

/** The same tile, as the same object, for as long as it stays put. */
function useStableTile(tile: BoardTileBox | null): BoardTileBox | null {
  const ref = useRef<BoardTileBox | null>(tile);
  const last = ref.current;
  if (
    tile === null
      ? last !== null
      : last === null || last.left !== tile.left || last.top !== tile.top || last.size !== tile.size
  ) {
    ref.current = tile;
  }
  return ref.current;
}

/**
 * Move the menu's one cursor to the row under the pointer.
 *
 * Bound to pointer movement rather than to entering the row. A menu opens
 * wherever the board says it belongs, which is under whatever the mouse was
 * last left on, and `pointerenter` fires for a row that merely appears beneath
 * a parked pointer. That took the cursor off the order the menu opened on and
 * put it on whichever row happened to land under the mouse — on a menu pushed
 * up off the bottom edge, often the last one, which is Delete. A player who had
 * not touched the mouse then had Enter aimed at deleting the unit.
 *
 * Movement is what a player using the pointer does to reach a row, so nothing
 * is lost by asking for it.
 */
export function followPointerCursor(event: ReactPointerEvent<HTMLButtonElement>) {
  if (document.activeElement === event.currentTarget) return;
  event.currentTarget.focus({ preventScroll: true, focusVisible: false });
}

export const boardMenuStyles = stylex.create({
  body: {
    minBlockSize: 0,
  },
  header: {
    minBlockSize: "44px",
    paddingBlock: awbrnVars.spacing2_5,
    paddingInlineStart: awbrnVars.spacing3_5,
    paddingInlineEnd: awbrnVars.spacing3_5,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    "--color-text-primary": awbrnVars.textOnInkStrong,
    "--color-text-secondary": awbrnVars.textOnInkSecondary,
  },
  list: {
    minBlockSize: 0,
    overflowY: "auto",
    overscrollBehavior: "contain",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    inlineSize: "100%",
    minBlockSize: "48px",
    paddingBlock: spacingVars["--spacing-1-5"],
    paddingInlineStart: awbrnVars.spacing2_5,
    paddingInlineEnd: awbrnVars.spacing3_5,
    margin: 0,
    borderWidth: 0,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: awbrnVars.rule,
    borderBlockStartWidth: { default: "1px", ":first-child": 0 },
    backgroundColor: {
      default: awbrnVars.sheet,
      // Under a pointer that hovers only: a tap in the sheet never leaves a
      // row lit as the cursor, which the sheet opens without.
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.markWash },
      ":focus": awbrnVars.markWash,
      ":active": awbrnVars.markWash,
    },
    color: colorVars["--color-text-primary"],
    fontFamily: "inherit",
    fontSize: awbrnVars.text15_5,
    fontWeight: 650,
    cursor: "pointer",
    outline: "none",
    textAlign: "start",
    transitionDuration: {
      default: "90ms",
      [pageLayout.reducedMotionMedia]: "0s",
    },
    transitionProperty: "background-color",
    transitionTimingFunction: awbrnVars.easeStep,
  },
  rowSpacious: {
    minBlockSize: "56px",
    fontSize: awbrnVars.text16,
  },
  // A command that cannot be sent stays legible and stays a key on the menu; it
  // simply refuses the cursor.
  rowInert: {
    backgroundColor: awbrnVars.sheet,
    cursor: "not-allowed",
    color: awbrnVars.textTertiary,
  },
  // The caret on the row under the cursor.
  caret: {
    flexShrink: 0,
    inlineSize: "16px",
    blockSize: "16px",
    color: awbrnVars.mark,
    opacity: {
      default: 0,
      [stylex.when.ancestor(":focus", menuRowMarker)]: 1,
      [pageLayout.hoverMedia]: {
        default: 0,
        [stylex.when.ancestor(":hover", menuRowMarker)]: 1,
      },
    },
  },
  caretShown: {
    opacity: 1,
  },
  sprite: {
    display: "block",
    flex: "0 0 auto",
  },
  rowName: {
    flex: "1 1 auto",
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  notice: {
    borderBlockStartWidth: borderVars["--border-width"],
    borderBlockStartStyle: "solid",
    borderBlockStartColor: awbrnVars.rule,
    backgroundColor: awbrnVars.paper,
  },
});

/**
 * The caret a chosen order wears. `isShown` holds it on a row the board
 * has chosen, wherever the keyboard is.
 */
export function MenuCaret({ isShown = false }: { isShown?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      fill="currentColor"
      viewBox="0 0 16 16"
      {...stylex.props(boardMenuStyles.caret, isShown && boardMenuStyles.caretShown)}
    >
      <path d="M5 3l6 5-6 5z" />
    </svg>
  );
}

/** Two visible frames: halfway, then there. */
const land = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

const styles = stylex.create({
  scope: {
    minBlockSize: 0,
  },
  panelInlineSize: (inlineSize: string) => ({ inlineSize }),
  panelMinInlineSize: (minInlineSize: string) => ({ minInlineSize }),
  panelMaxInlineSize: (maxInlineSize: string) => ({ maxInlineSize }),
  panelUnplaced: {
    opacity: 0,
  },
  // The menu is a window the board opened: the standard panel, lifted to the
  // level reserved for content that overlays other content.
  boardMenu: {
    position: "absolute",
    display: "flex",
    margin: 0,
    padding: 0,
    inlineSize: boardMenuLayout.buildInlineSize,
    maxInlineSize: boardMenuLayout.buildMaxInlineSize,
    borderWidth: borderVars["--border-width"],
    borderStyle: "solid",
    borderColor: colorVars["--color-border-emphasized"],
    borderRadius: radiusVars["--radius-container"],
    backgroundColor: colorVars["--color-background-surface"],
    boxShadow: shadowVars["--shadow-high"],
    color: colorVars["--color-text-primary"],
    zIndex: 2,
    overflow: "hidden",
  },
  // On the board it wears the docked menu's sheet, beside the tile it is about.
  anchoredMenu: {
    animationName: {
      default: land,
      [pageLayout.reducedMotionMedia]: "none",
    },
    animationDuration: "90ms",
    animationTimingFunction: awbrnVars.easeStep,
    inlineSize: boardMenuLayout.anchoredInlineSize,
    borderStyle: "none",
    backgroundColor: awbrnVars.sheet,
  },
  // Inside the body, below the handle's reserve, and centered on the sheet
  // header's 56px row (`BuildMenu`).
  sheetClose: {
    position: "absolute",
    insetBlockStart: `calc(${spacingVars["--spacing-6"]} + ${spacingVars["--spacing-1-5"]})`,
    insetInlineEnd: "6px",
    zIndex: 2,
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: "44px",
    paddingInline: 0,
    color: awbrnVars.textOnInkStrong,
  },
  sheetCloseOnArmy: {
    color: awbrnVars.ink900,
  },
  sheet: {
    // A sheet takes the whole bottom edge; the stock dialog width cap would
    // leave it floating in the middle of the screen instead.
    maxWidth: "100%",
    backgroundColor: awbrnVars.ink900,
    borderRadius: boardMenuLayout.sheetBorderRadius,
    borderBlockEndWidth: 0,
  },
  sheetBody: {
    position: "relative",
    minBlockSize: 0,
    outline: "none",
    // The BottomSheet handle is out of flow. Reserve its space above the menu.
    paddingBlockStart: spacingVars["--spacing-6"],
    // The sheet ends at the bottom edge of the device, clear of the home
    // indicator.
    paddingBlockEnd: "env(safe-area-inset-bottom, 0px)",
  },
});
