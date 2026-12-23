import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import {
  borderVars,
  colorVars,
  focusVars,
  radiusVars,
  spacingVars,
  textSizeVars,
  typographyVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  BoardMenuShell,
  boardMenuStyles,
  focusPreferredOrder,
  followPointerCursor,
  ignoreHeldCommit,
  MenuCaret,
  menuRowMarker,
  walkOrders,
  type AnchorClearance,
  type BoardMenuPresentation,
} from "#/matches/components/BoardMenu.tsx";
import { inputModality, scriptFocusOptions } from "#/canvas_courier/input_modality.ts";
import { Icon } from "@astryxdesign/core/Icon";
import { IconClose } from "#/ui/icons.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { armyGround } from "#/ui/armyGround.ts";
import { Button } from "#/ui/Button.tsx";
import { boardMenuLayout } from "#/matches/components/boardMenuLayout.stylex.ts";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { UiSprite } from "#/components/UiSprite.tsx";
import { AttackEngagement, Attacker, UnitSprite } from "#/matches/components/AttackEngagement.tsx";
import { useCoverReport } from "#/matches/components/useBoardCover.ts";
import { engagementLabel } from "#/matches/components/attack_forecast.ts";
import { getFactionByCode } from "#/factions.ts";
import { tileWords } from "#/matches/components/board_announcements.ts";
import { leavingState, settleLeaving, type Leaving } from "#/matches/components/order_leaving.ts";
import {
  aimAnnouncement,
  dockRows,
  isUnload,
  unloadLabel,
  type UnloadOption,
} from "#/matches/components/unload_orders.ts";
import type {
  AttackForecast,
  CargoBadge,
  Dismissal,
  DropAim,
  UnitActionOption,
  UnitBadge,
  UnitKind,
} from "#/wasm/awbrn_wasm.js";

interface UnitActionMenuProps {
  /** Where a cargo would land, once a tile is aimed at. */
  aim?: DropAim;
  /** Where the board was pressed, in surface pixels. Null when no pointer opened it. */
  anchor: { x: number; y: number } | null;
  /** How far the menu stays from the anchor, to leave its tile in view. */
  anchorClearance?: AnchorClearance;
  /** The tile the menu is about: the menu follows it as the camera moves. */
  anchorTile?: { x: number; y: number } | null;
  /**
   * The Unload row whose cargo is being put down. The board picks the tile, so
   * the menu asks only for the commit or the way back.
   */
  armed?: number;
  /** The unit being commanded, named at the head of a menu that forecasts. */
  attacker?: UnitBadge;
  /** Why the orders are inert, when they are. */
  disabledReason?: string;
  isEnabled: boolean;
  onChoose: (index: number) => void;
  /**
   * Let go of the orders. Settles true when the engine kept them open, which
   * brings back orders a key put away at once.
   */
  onDismiss: (how: Dismissal) => Promise<boolean>;
  /** The board menu's caret moved onto this order, or off every order. */
  onHighlight?: (index: number | null) => void;
  onRestoreFocus: () => void;
  /**
   * Where the phone's orders begin down the page while they stand at its foot,
   * in CSS pixels, and null once they go, so the board can keep the unit's
   * tile clear of them.
   */
  onCover?: (ordersTop: number | null) => void;
  /** False when the board menu opens without lighting an order. */
  opensWithCaret?: boolean;
  options: UnitActionOption[];
  /**
   * Who holds the army a target is of, by its faction code, named as an
   * action names them ("Misty"), or null where nobody is named. The phone's
   * Fire keys say whose unit each target is with it.
   */
  ownerOf?: (factionCode: string) => string | null;
  /**
   * Which order the menu opens on. A drag released on an enemy has already said
   * what the player meant, so the menu says it back.
   */
  preselected?: number;
  /**
   * `board`: a menu beside the tile. `dock`: the phone's order dock, in place
   * of the tile row and the dock. `sheet`: the same dock, standing on its own
   * at the foot of the page, for a finger or a narrow page.
   */
  presentation: BoardMenuPresentation | "dock";
}

/**
 * What the unit does where it is going: the menu the source game opens at the
 * end of a move.
 *
 * This is the only thing on the board that commits an order. Arriving somewhere
 * decides nothing, which is what makes a mis-tap cost a step back rather than a
 * unit. Every entry here was accepted by the AWVM reducer against this player's
 * own observation; the interface never decides what a unit may do.
 */
export function UnitActionMenu({
  aim,
  anchor,
  anchorClearance,
  anchorTile,
  armed,
  attacker,
  disabledReason,
  isEnabled,
  onChoose,
  onDismiss,
  onHighlight,
  onRestoreFocus,
  onCover,
  opensWithCaret,
  options,
  ownerOf,
  preselected,
  presentation,
}: UnitActionMenuProps) {
  // Which order is waiting on a second press, if any. It is held by identity
  // rather than by index: the engine may re-offer the orders while the question
  // is on screen, and a remembered index would then commit whatever moved into
  // that row.
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const handleChoose = useCallback(
    (index: number) => {
      const option = options[index];
      if (option && needsConfirmation(option)) {
        setPendingKey(rowKey(option));
        return;
      }
      onChoose(index);
    },
    [onChoose, options],
  );

  const pendingIndex =
    pendingKey === null ? -1 : options.findIndex((o) => rowKey(o) === pendingKey);
  const pending = pendingIndex === -1 ? undefined : options[pendingIndex];

  const cancelConfirmation = useCallback(() => setPendingKey(null), []);
  const confirmPending = useCallback(() => {
    if (isEnabled && pendingIndex !== -1) onChoose(pendingIndex);
  }, [isEnabled, onChoose, pendingIndex]);

  const armedOption = armed === undefined ? undefined : options[armed];
  const unloading: Unloading | undefined =
    armed !== undefined && isUnload(armedOption)
      ? { aim, index: armed, option: armedOption }
      : undefined;
  const commitUnload = useCallback(() => {
    if (isEnabled && unloading?.aim) onChoose(unloading.index);
  }, [isEnabled, onChoose, unloading?.aim, unloading?.index]);
  // A pointer aims a lone cargo before its row is armed. That row is then the
  // chosen one, as the aimed commit is once armed.
  const aimedRow = unloading ? undefined : aim?.row;

  // Orders that are certainly closing leave the page with the key that closed
  // them, in the frame the board drops their ghost, rather than frames later
  // when the engine's word that they closed comes back. Back closes them
  // unless a cargo is armed, when it disarms; Close always does. A press
  // outside may be the aim or the second press that fires, so it waits for
  // the engine. They come back only if the engine says it kept them, however
  // long it takes to say anything, and then without taking the keyboard.
  // Held for these orders alone: the engine offering others shows those.
  const [leaving, setLeaving] = useState<Leaving<readonly UnitActionOption[]> | null>(null);
  const shown = leavingState(leaving, options);
  const leave = useCallback(
    (how: Dismissal) => {
      setLeaving({ orders: options, isKept: false });
      // A question asked goes with the orders: kept, they come back as the
      // list, not as the question, whose safe key would take the keyboard.
      setPendingKey(null);
      void onDismiss(how).then((isKept) =>
        setLeaving((current) => settleLeaving(current, options, isKept)),
      );
    },
    [onDismiss, options],
  );
  const isArmedToUnload = unloading !== undefined;
  const stepBack = useCallback(() => {
    if (isArmedToUnload) void onDismiss("back");
    else leave("back");
  }, [isArmedToUnload, leave, onDismiss]);
  const pressOutside = useCallback(() => void onDismiss("pressOutside"), [onDismiss]);
  const close = useCallback(() => leave("close"), [leave]);

  // The caret means one thing: the engine lights the drop tiles of the
  // Unload row under it, and the reach again once it leaves the orders.
  const highlighted = useRef<number | null>(null);
  const highlight = useCallback(
    (index: number | null) => {
      if (!onHighlight || highlighted.current === index) return;
      highlighted.current = index;
      onHighlight(index);
    },
    [onHighlight],
  );

  // Armed, the board takes the keyboard: its arrows, E and Q aim, in every
  // presentation, since a dock can be driven by a keyboard too. Stepping back
  // returns the caret to the Unload row that was armed.
  const bodyRef = useRef<HTMLElement>(null);
  const armedRow = useRef<number | undefined>(undefined);
  const unloadingRow = unloading?.index;
  useEffect(() => {
    const previous = armedRow.current;
    armedRow.current = unloadingRow;
    if (unloadingRow !== undefined && previous === undefined) {
      onRestoreFocus();
    } else if (unloadingRow === undefined && previous !== undefined) {
      bodyRef.current
        ?.querySelector<HTMLButtonElement>(`[data-order-index="${previous}"]`)
        ?.focus(scriptFocusOptions());
    }
  }, [onRestoreFocus, unloadingRow]);

  const announcement = (
    <VisuallyHidden aria-live="polite">
      {unloading?.aim ? aimAnnouncement(unloading.option.cargo, unloading.aim) : ""}
    </VisuallyHidden>
  );

  if (shown === "hidden") return null;
  const isBack = shown === "back";
  const hasForecast = options.some((option) => option.forecast);

  // A finger's orders stand at the foot of the screen, as the phone's dock
  // does, rather than in a modal sheet over the board: drop tiles are picked
  // on the board, a Fire key is told apart by its target, and the board
  // keeps the unit's tile above them.
  if (presentation === "dock" || presentation === "sheet") {
    return (
      <OrderDock
        aimedRow={aimedRow}
        announcement={announcement}
        attacker={attacker}
        disabledReason={disabledReason}
        isEnabled={isEnabled}
        isFloating={presentation === "sheet"}
        onBack={stepBack}
        onCancelPending={cancelConfirmation}
        onChoose={handleChoose}
        onClose={close}
        onCommitUnload={commitUnload}
        onConfirmPending={confirmPending}
        onCover={onCover}
        onRestoreFocus={onRestoreFocus}
        options={options}
        ownerOf={ownerOf}
        pending={pending}
        preselected={preselected}
        ref={bodyRef}
        takesFocus={!isBack}
        unloading={unloading}
      />
    );
  }

  return (
    <BoardMenuShell
      anchor={anchor}
      anchorClearance={anchorClearance}
      anchorTile={anchorTile}
      label={ordersLabel(attacker)}
      onDismiss={stepBack}
      onPressOutside={pressOutside}
      // A menu with an engagement on it is as wide as its widest engagement
      // needs, never narrower than the floor set for one, so its figures keep
      // the same margin from its edge as its words. Orders that are only words
      // keep the narrow menu they have always had.
      inlineSize={
        hasForecast ? boardMenuLayout.actionForecastFitInlineSize : boardMenuLayout.actionInlineSize
      }
      maxInlineSize={hasForecast ? boardMenuLayout.actionForecastMaxInlineSize : undefined}
      minInlineSize={hasForecast ? boardMenuLayout.actionForecastInlineSize : undefined}
      onRestoreFocus={onRestoreFocus}
      opensWithCaret={opensWithCaret && !isBack}
      presentation="board"
    >
      {() => (
        <VStack
          gap={0}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) highlight(null);
          }}
          onPointerLeave={(event) => {
            highlight(null);
            // Armed, the board aims: a pointer leaving for it takes the
            // keyboard back with it, so arrows and Enter aim and drop again.
            if (unloading && event.currentTarget.contains(document.activeElement)) {
              onRestoreFocus();
            }
          }}
          ref={bodyRef}
          xstyle={boardMenuStyles.body}
        >
          {announcement}
          <HStack align="center" gap={3} justify="between" xstyle={boardMenuStyles.header}>
            {/* The unit is the same for every order below, so it is said once
                here rather than repeated down the list. Armed, the cargo is
                what is being decided about. */}
            {unloading ? (
              <Attacker badge={unloading.option.cargo} spriteScale={1} />
            ) : attacker && !pending ? (
              <Attacker badge={attacker} spriteScale={1} />
            ) : (
              <Text type="label" xstyle={styles.heading}>
                {pending ? pending.name : "Orders"}
              </Text>
            )}
          </HStack>

          {unloading ? (
            <VStack gap={0} xstyle={boardMenuStyles.list}>
              <UnloadCommit isEnabled={isEnabled} onCommit={commitUnload} unloading={unloading} />
              {/* Back does not follow the pointer: crossing it on the way to
                  the board must not choose it over the aimed Unload. */}
              <button
                onClick={stepBack}
                type="button"
                {...stylex.props(menuRowMarker, boardMenuStyles.row)}
              >
                <MenuCaret />
                <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
                  Back
                </Text>
              </button>
            </VStack>
          ) : pending ? (
            <ConfirmOrder
              isEnabled={isEnabled}
              onCancel={cancelConfirmation}
              onConfirm={confirmPending}
              option={pending}
            />
          ) : (
            <VStack gap={0} xstyle={boardMenuStyles.list}>
              {options.map((option, index) => (
                <OrderRow
                  index={index}
                  isChosen={index === aimedRow}
                  isEnabled={isEnabled}
                  isPreselected={index === preselected}
                  key={rowKey(option)}
                  onChoose={handleChoose}
                  onHighlight={highlight}
                  option={option}
                  ownerOf={ownerOf}
                  spriteScale={1}
                  title={disabledReason}
                />
              ))}
            </VStack>
          )}

          {isEnabled || !disabledReason ? null : (
            <VStack gap={0} paddingBlock={2} paddingInline={3} xstyle={boardMenuStyles.notice}>
              <Text color="secondary" type="supporting">
                {disabledReason}
              </Text>
            </VStack>
          )}
        </VStack>
      )}
    </BoardMenuShell>
  );
}

/**
 * Orders the menu asks about twice.
 *
 * Everything else a unit can do is either reversible or ends in a unit still
 * standing on the board. Delete is the one order whose result cannot be
 * reconsidered — and if it takes the owner's last unit, it ends the match — so
 * it is the one order that costs a second press.
 */
function needsConfirmation(option: UnitActionOption): boolean {
  return option.action.type === "delete";
}

/** What deleting a unit costs beyond the unit, when it is the army's last. */
function lastUnitWarning(option: UnitActionOption): string | null {
  return option.action.type === "delete" && option.action.last_unit
    ? "Your last unit. Without it you lose the match."
    : null;
}

/**
 * The second press: the way through and the way out.
 *
 * It warns only of the last unit. The header names the order, the key that
 * commits it is the one red key in the system, and a menu that asks again is
 * already saying the order is final; a sentence repeating that is a sentence
 * a player learns to skip.
 *
 * The way out is the lower key: Delete is the last order in the list, so a
 * second press where the first one landed keeps the unit.
 *
 * It replaces the list inside the same menu rather than opening a window over
 * it, so the board menu stays one object under the cursor. (A finger's orders
 * are the dock's, which asks the same in its own keys.)
 */
function ConfirmOrder({
  isEnabled,
  onCancel,
  onConfirm,
  option,
}: {
  isEnabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  option: UnitActionOption;
}) {
  const warning = lastUnitWarning(option);
  return (
    <VStack gap={0} xstyle={boardMenuStyles.list}>
      {warning ? (
        <VStack gap={0} paddingBlock={2} paddingInline={3} xstyle={boardMenuStyles.notice}>
          <Text type="supporting">{warning}</Text>
        </VStack>
      ) : null}
      <button
        disabled={!isEnabled}
        onClick={onConfirm}
        onPointerMove={followPointerCursor}
        type="button"
        {...stylex.props(boardMenuStyles.row, styles.rowCommit)}
      >
        <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
          {option.name}
        </Text>
      </button>
      <button
        // The board menu carries a cursor, and it opens on the harmless answer,
        // so the key that committed nothing a moment ago still commits nothing.
        autoFocus
        onClick={onCancel}
        onPointerMove={followPointerCursor}
        type="button"
        // These keys stand where the orders stood, in a frame that did not
        // change size, so they are the same key. A row that grew on the second
        // press would read as the menu moving under the player.
        {...stylex.props(boardMenuStyles.row)}
      >
        <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
          Cancel
        </Text>
      </button>
    </VStack>
  );
}

/**
 * One order, named the way the game names it.
 *
 * Targeted orders carry their tile because a unit may have more than one
 * destination or target from the same square and the order name alone would
 * not say which. An attack that AWVM could forecast carries the engagement
 * instead: a coordinate says which enemy only to a player willing to go and
 * look, and the tile is the least of what they need to know about it.
 */
function OrderRow({
  attackerUnit,
  index,
  isChosen = false,
  isCompact = false,
  isEnabled,
  isOverClose = false,
  isPreselected,
  isTileNamed = false,
  isWide = false,
  onChoose,
  onHighlight,
  option,
  ownerOf,
  spriteScale,
  title,
}: {
  /** The kind of unit the orders are for, which a Fire key's target may share. */
  attackerUnit?: UnitKind;
  index: number;
  /** The board has chosen this row: a lone cargo aimed before it was armed. */
  isChosen?: boolean;
  /** A dock key sharing its row: the caret's slot goes to the name. */
  isCompact?: boolean;
  isEnabled: boolean;
  /**
   * A dock key over the last row: only the last row shares its width with
   * the close key, so a Fire key above it reaches over the close key's
   * column, and its target's kind has the room.
   */
  isOverClose?: boolean;
  isPreselected: boolean;
  /** A dock Fire key that reads as another does: its tile tells the two apart. */
  isTileNamed?: boolean;
  /** The phone order dock: the forecast sits at the end of the row. */
  isWide?: boolean;
  onChoose: (index: number) => void;
  onHighlight?: (index: number | null) => void;
  option: UnitActionOption;
  ownerOf?: (factionCode: string) => string | null;
  spriteScale: 1 | 2;
  title?: string;
}) {
  const target =
    option.action.type === "move" &&
    (option.action.action.type === "attack" || option.action.action.type === "launch")
      ? option.action.action.target
      : null;
  const forecast = option.forecast;
  const unload = isUnload(option) ? option : undefined;

  return (
    <button
      aria-label={
        forecast
          ? engagementLabel(option.name, forecast, target ?? undefined, ownerOf)
          : unload
            ? unloadLabel(unload)
            : undefined
      }
      data-order-index={index}
      // The shell moves the cursor here when the menu opens, so the order the
      // player has already indicated is the one under their thumb.
      data-preselected={isPreselected ? "" : undefined}
      disabled={!isEnabled}
      onClick={() => onChoose(index)}
      onFocus={onHighlight ? () => onHighlight(index) : undefined}
      // The cursor follows the pointer rather than doubling it: entering a row
      // moves the one cursor there, so hover and keyboard never light two rows.
      onPointerMove={(event) => {
        followPointerCursor(event);
        // Back onto the row that kept the focus while the pointer was away.
        onHighlight?.(index);
      }}
      title={isEnabled ? undefined : title}
      type="button"
      {...stylex.props(
        menuRowMarker,
        boardMenuStyles.row,
        spriteScale === 2 && boardMenuStyles.rowSpacious,
        isWide && styles.dockRow,
        isWide && index === 0 && !needsConfirmation(option) && styles.dockLead,
        // Only a Fire row's forecast needs more than the dock's 52px, so the
        // dock holds one height from the orders to an armed Unload.
        isWide && forecast && styles.dockOrder,
        isWide && forecast && isOverClose && styles.dockOverClose,
        isCompact && styles.dockKeyCompact,
        needsConfirmation(option) && styles.rowDestructive,
        isWide && needsConfirmation(option) && styles.dockDestructive,
        needsConfirmation(option) && styles.rowSeparated,
        isChosen && styles.rowAimed,
        !isEnabled && boardMenuStyles.rowInert,
      )}
    >
      {/* A Fire key is led by its target, and the board never aims one, so
          its caret's slot goes to the target's name and tile. */}
      {isCompact || (isWide && forecast) ? null : <MenuCaret isShown={isChosen} />}
      <HStack as="span" xstyle={[styles.orderBody, isWide && styles.orderBodyWide]}>
        {isWide && forecast ? (
          <DockTarget
            attackerUnit={attackerUnit}
            forecast={forecast}
            order={option.name}
            ownerOf={ownerOf}
            tile={isTileNamed ? target : null}
          />
        ) : (
          <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
            {/* The sprite names the cargo, as Fire's names its target. */}
            {unload ? "Unload" : option.name}
          </Text>
        )}
        {forecast ? (
          <HStack as="span" xstyle={[styles.forecast, isWide && styles.forecastWide]}>
            <AttackEngagement
              forecast={forecast}
              isProminent={isWide}
              isTargetShown={!isWide}
              spriteScale={2}
            />
          </HStack>
        ) : null}
      </HStack>
      {unload ? <CargoSprite cargo={unload.cargo} /> : null}
      {target && !forecast ? (
        <Text color="inherit" type="inherit" xstyle={styles.target}>
          {tileWords(target)}
        </Text>
      ) : null}
    </button>
  );
}

/**
 * What a Fire key on the phone dock is aimed at: the order, as every other
 * key in the dock names its own, beside the target's art, and the target's
 * kind and the health it stands at on one line beneath. The key is no taller
 * for it.
 *
 * Every key in the dock says Fire, so its target tells two of them apart.
 * Where the target is of the firing unit's own kind, its art differs from
 * the firing unit's by color alone, so its owner is named after its kind
 * ("Recon · Misty"); otherwise its kind is enough. The tile is left to the
 * board, which draws the target where it stands, and to the key's label,
 * unless two keys would read the same: then the tile names it too, ahead
 * of a unit's kind (the art says that) and after any other target's.
 */
function DockTarget({
  attackerUnit,
  forecast,
  order,
  ownerOf,
  tile = null,
}: {
  attackerUnit?: UnitKind;
  forecast: AttackForecast;
  order: string;
  ownerOf?: (factionCode: string) => string | null;
  /**
   * The target's tile, for a key that would read the same as another. Ahead
   * of a unit's kind: shorter than the longest kind, it always has the room,
   * and the kind after it, the same on both keys and drawn by the art, is
   * what gives way. A target with no art keeps its name first.
   */
  tile?: { x: number; y: number } | null;
}) {
  const target = forecast.target;
  const isBound = forecast.healthHidden;
  const isTileFirst = tile !== null && target.type === "unit";
  const owner =
    target.type === "unit" && target.unit === attackerUnit
      ? ownerWord(target.factionCode, ownerOf)
      : null;
  const health =
    target.type !== "unit"
      ? null
      : isBound || target.health === undefined
        ? "HP hidden"
        : `${target.health} HP`;
  return (
    <HStack as="span" align="center" xstyle={styles.dockTarget}>
      {target.type === "unit" ? (
        <UnitSprite badge={isBound ? { ...target, health: undefined } : target} scale={2} />
      ) : null}
      <VStack as="span" gap={0} xstyle={styles.dockTargetText}>
        <Text color="inherit" type="inherit" xstyle={styles.dockTargetName}>
          {order}
        </Text>
        {/* One line: the kind first, whole, and then whose it is and the
            health it stands at where there is room, the line hiding each
            where there is not (the sprite's color and digit say them too).
            Each part after the kind brings its own separator, so a part
            dropped leaves nothing at the edge. A key that would read as
            another's names its tile too, ahead of a unit's kind. */}
        <HStack as="span" wrap="wrap" xstyle={styles.dockTargetOrder}>
          {isTileFirst ? (
            <Text color="inherit" type="inherit" xstyle={styles.dockTargetPart}>
              {tileWords(tile)}
            </Text>
          ) : null}
          <Text color="inherit" type="inherit" xstyle={styles.dockTargetKind}>
            {isTileFirst ? `· ${target.name}` : target.name}
          </Text>
          {tile === null || isTileFirst ? null : (
            <Text color="inherit" type="inherit" xstyle={styles.dockTargetPart}>
              · {tileWords(tile)}
            </Text>
          )}
          {owner === null ? null : (
            <Text color="inherit" type="inherit" xstyle={styles.dockTargetPart}>
              · {owner}
            </Text>
          )}
          {health === null ? null : (
            <Text color="inherit" type="inherit" xstyle={styles.dockTargetPart}>
              · {health}
            </Text>
          )}
        </HStack>
      </VStack>
    </HStack>
  );
}

/**
 * Whose a unit is, as an order names it: its player, or its army where no
 * player is named, as on the planner's board. A part of its own after the
 * kind, so a bare name: a possessive would hang off the line.
 */
function ownerWord(
  factionCode: string,
  ownerOf?: (factionCode: string) => string | null,
): string | null {
  return ownerOf?.(factionCode) || getFactionByCode(factionCode)?.displayName || null;
}

/**
 * The orders whose dock keys would read the same but for the tile: one
 * order on targets of one kind, army and health as shown.
 */
function lookAlikes(options: readonly UnitActionOption[]): Set<number> {
  const looks = options.map((option) => {
    const forecast = option.forecast;
    if (!forecast) return null;
    const target = forecast.target;
    if (target.type !== "unit") return `${option.name}|${target.name}`;
    // Health hidden reads the same however it came to be hidden.
    const health = forecast.healthHidden || target.health === undefined ? null : target.health;
    return `${option.name}|${target.unit}|${target.factionCode}|${health}`;
  });
  return new Set(
    looks.flatMap((look, index) =>
      look !== null && looks.indexOf(look) !== looks.lastIndexOf(look) ? [index] : [],
    ),
  );
}

/** What names one row of the menu: the order, and what it acts on. */
function rowKey(option: UnitActionOption): string {
  return `${option.name}-${orderKey(option)}`;
}

/**
 * A stable key for an order.
 *
 * Targeted entries can share a name, so their identity includes the target (and
 * cargo where applicable) to prevent React reusing the wrong row.
 */
function orderKey(option: UnitActionOption): string {
  if (option.action.type === "delete") {
    return "delete";
  }
  if (option.action.type === "unload") {
    return `unload-${option.action.cargo_id}`;
  }
  const action = option.action.action;
  if (action.type === "attack" || action.type === "launch") {
    return `${action.type}-${action.target.x},${action.target.y}`;
  }
  if (action.type === "repair") {
    return `repair-${action.target_id}`;
  }
  return action.type;
}

/** A cargo being put down: its row, and the tile it would land on. */
interface Unloading {
  aim: DropAim | undefined;
  index: number;
  option: UnloadOption;
}

/**
 * The cargo as the board draws it, at 2x: its health, and its low-fuel or
 * low-ammo mark held still in the corner the board flashes it in.
 */
function CargoSprite({ cargo }: { cargo: CargoBadge }) {
  const mark = cargo.lowFuel ? "LowFuel.png" : cargo.lowAmmo ? "LowAmmo.png" : null;
  return (
    <Stack as="span" xstyle={styles.cargo}>
      <UnitSprite badge={cargo} scale={2} />
      {mark ? <UiSprite name={mark} scale={2} xstyle={styles.cargoMark} /> : null}
    </Stack>
  );
}

/**
 * The armed Unload key. It stays a key while nothing is aimed, inert rather
 * than disabled, so a screen reader can still land on it and hear why.
 */
function UnloadCommit({
  isEnabled,
  isWide = false,
  onCommit,
  unloading,
}: {
  isEnabled: boolean;
  isWide?: boolean;
  onCommit: () => void;
  unloading: Unloading;
}) {
  const isAimed = unloading.aim !== undefined;
  return (
    <button
      aria-disabled={!isAimed || !isEnabled}
      aria-label={
        unloading.aim
          ? `Unload ${aimAnnouncement(unloading.option.cargo, unloading.aim)}`
          : "Unload, no tile aimed"
      }
      onClick={onCommit}
      onPointerMove={isWide ? undefined : followPointerCursor}
      type="button"
      {...stylex.props(
        menuRowMarker,
        boardMenuStyles.row,
        isWide && styles.dockRow,
        isAimed ? styles.rowAimed : boardMenuStyles.rowInert,
      )}
    >
      <MenuCaret isShown={isAimed} />
      <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
        Unload
      </Text>
      {isWide ? <CargoSprite cargo={unloading.option.cargo} /> : null}
    </button>
  );
}

/**
 * The phone order dock: the orders stand over the tile row and the dock, so the
 * board stays tappable for another target.
 */
function OrderDock({
  aimedRow,
  announcement,
  attacker,
  disabledReason,
  isEnabled,
  isFloating,
  onBack,
  onCancelPending,
  onChoose,
  onClose,
  onCommitUnload,
  onConfirmPending,
  onCover,
  onRestoreFocus,
  options,
  ownerOf,
  pending,
  preselected,
  ref,
  takesFocus,
  unloading,
}: {
  aimedRow: number | undefined;
  announcement: ReactNode;
  attacker?: UnitBadge;
  disabledReason?: string;
  isEnabled: boolean;
  /** Over the foot of the page, where no tile row and dock stand to replace. */
  isFloating: boolean;
  onBack: () => void;
  onCancelPending: () => void;
  onChoose: (index: number) => void;
  onClose: () => void;
  onCommitUnload: () => void;
  onConfirmPending: () => void;
  onCover?: (ordersTop: number | null) => void;
  onRestoreFocus: () => void;
  options: UnitActionOption[];
  ownerOf?: (factionCode: string) => string | null;
  pending: UnitActionOption | undefined;
  /** The order the board chose for the dock to open on, if any. */
  preselected?: number;
  ref: RefObject<HTMLElement | null>;
  /** False for orders that came back, which leave the keyboard where it is. */
  takesFocus: boolean;
  unloading: Unloading | undefined;
}) {
  // The dock takes the keyboard when it opens, as the board's menu does: a
  // key lights the order the board chose for it, or the first, and a mouse
  // lights it without the ring. A finger that tapped did not ask for a
  // cursor, so the dock itself takes the keyboard without lighting a row,
  // and an arrow lights one; one that dragged onto a target chose it, and
  // that order is lit. Leaving, the board gets the keyboard back rather
  // than the page. The arrows walk the orders alone: Close is a Tab away,
  // and Escape does what it does.
  const rowsRef = useRef<HTMLElement>(null);
  const warning = pending ? lastUnitWarning(pending) : null;
  const alike = lookAlikes(options);
  const restoreFocus = useEffectEvent(onRestoreFocus);
  useEffect(() => {
    // Orders that came back take nothing.
    if (takesFocus && inputModality() === "touch" && preselected === undefined) {
      ref.current?.focus(scriptFocusOptions());
    } else if (takesFocus) {
      focusPreferredOrder(rowsRef.current);
    }
    return () => {
      if (document.activeElement === null || document.activeElement === document.body) {
        restoreFocus();
      }
    };
    // Only the dock's opening places the keyboard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);
  // A question asked or answered in place takes the key that had the
  // keyboard away with it; the keyboard stays in the dock.
  const isArmed = unloading !== undefined;
  useEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) {
      focusPreferredOrder(rowsRef.current);
    }
  }, [isArmed, pending]);
  useCoverReport(ref, onCover);

  return (
    // The same window the board opens beside the tile, docked at the foot:
    // the same role and name, and the same keys.
    <section
      aria-label={ordersLabel(attacker)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onBack();
          return;
        }
        walkOrders(event, rowsRef.current);
      }}
      onKeyDownCapture={ignoreHeldCommit}
      ref={ref}
      role="dialog"
      tabIndex={-1}
      {...stylex.props(
        styles.dock,
        isFloating && styles.dockFloating,
        attacker && armyGround.ground(attacker.factionCode),
      )}
    >
      {announcement}
      {/* Armed in place, the head names the order. A lone order leaves room
          to name the unit, as the desktop menu's head does; more would push
          the dock over the board's foot, where the destination may be. */}
      {unloading ? null : pending ? (
        <p {...stylex.props(styles.dockHead)}>{pending.name}</p>
      ) : attacker && options.length === 1 ? (
        <VStack xstyle={styles.dockHead}>
          <Attacker badge={attacker} spriteScale={1} />
        </VStack>
      ) : null}
      {!isEnabled && disabledReason ? (
        <p {...stylex.props(styles.dockNotice)}>{disabledReason}</p>
      ) : null}
      {warning ? <p {...stylex.props(styles.dockNotice)}>{warning}</p> : null}
      <Stack as="span" ref={rowsRef} xstyle={styles.dockRows}>
        {unloading ? (
          <>
            <UnloadCommit
              isEnabled={isEnabled}
              isWide
              onCommit={onCommitUnload}
              unloading={unloading}
            />
            <button
              onClick={onBack}
              type="button"
              {...stylex.props(boardMenuStyles.row, styles.dockRow)}
            >
              <MenuCaret />
              <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
                Back
              </Text>
            </button>
          </>
        ) : pending ? (
          <>
            <button
              disabled={!isEnabled}
              onClick={onConfirmPending}
              type="button"
              {...stylex.props(boardMenuStyles.row, styles.dockRow, styles.rowCommit)}
            >
              <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
                {pending.name}
              </Text>
            </button>
            <button
              // A confirmation opens on the safe key.
              autoFocus
              onClick={onCancelPending}
              type="button"
              {...stylex.props(boardMenuStyles.row, styles.dockRow)}
            >
              <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
                Keep {attacker?.name ?? "the unit"}
              </Text>
            </button>
          </>
        ) : (
          dockRows(options).map((row, rowIndex, rows) => {
            const keys = row.map((index) => (
              <OrderRow
                attackerUnit={attacker?.unit}
                index={index}
                isChosen={index === aimedRow}
                isCompact={row.length > 1}
                isEnabled={isEnabled}
                isOverClose={row.length === 1 && rowIndex < rows.length - 1}
                // The order a drag released on a target chose, as the
                // board's menu lights it.
                isPreselected={index === preselected}
                isTileNamed={alike.has(index)}
                isWide
                key={rowKey(options[index]!)}
                onChoose={onChoose}
                option={options[index]!}
                ownerOf={ownerOf}
                spriteScale={2}
                title={disabledReason}
              />
            ));
            return row.length === 1 ? (
              keys
            ) : (
              <Stack as="span" key={row.join("|")} xstyle={styles.dockSplit(row.length)}>
                {keys}
              </Stack>
            );
          })
        )}
      </Stack>
      <Button
        icon={<Icon icon={IconClose} />}
        isIconOnly
        label="Close the orders"
        onClick={onClose}
        tooltip="Close"
        variant="secondary"
        xstyle={styles.dockCancel}
      />
    </section>
  );
}

/** The close key at the dock's foot, as wide as it is tall. */
const DOCK_CLOSE_SIZE = "52px";

/** Two visible frames: halfway, then there. */
const land = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

const styles = stylex.create({
  cargo: {
    position: "relative",
    flex: "0 0 auto",
  },
  // The board's status corner: the bottom left of the sprite.
  cargoMark: {
    position: "absolute",
    insetInlineStart: 0,
    insetBlockEnd: 0,
  },
  // The armed Unload with a tile aimed: chosen, as the caret's row is.
  rowAimed: {
    backgroundColor: awbrnVars.markWash,
  },
  dockSplit: (columns: number) => ({
    display: "grid",
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    gap: spacingVars["--spacing-2"],
  }),
  orderBody: {
    display: "grid",
    gap: spacingVars["--spacing-1-5"],
    flexGrow: 1,
    minInlineSize: 0,
  },
  // A Fire card's figures stand beside its target while the target's longest
  // word still fits there, and under it once it would not.
  orderBodyWide: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacingVars["--spacing-3"],
  },
  forecast: {
    display: "flex",
    minInlineSize: 0,
  },
  // Asks of its line no more than its longest word, so the figures wrap
  // under it only when that cannot fit beside them, and never break into it.
  dockTarget: {
    flex: "1 1 0",
    minInlineSize: 0,
    gap: {
      default: spacingVars["--spacing-3"],
      [pageLayout.narrowestPhoneMedia]: spacingVars["--spacing-2"],
    },
  },
  dockTargetText: {
    minInlineSize: 0,
  },
  // The order, at the size every other key in the dock names its own. The
  // narrowest card sets it a step smaller.
  dockTargetName: {
    fontSize: {
      default: awbrnVars.text17,
      [pageLayout.narrowestPhoneMedia]: awbrnVars.text15,
    },
    fontWeight: 750,
    lineHeight: 1.15,
  },
  // The target, under the order aimed at it, held to one line: a part that
  // wraps falls below it, out of sight. It recedes by opacity, as the
  // forecast's labels do, so it stays legible under the cursor's wash.
  dockTargetOrder: {
    // About a space, so a separator sits midway between its two parts.
    columnGap: spacingVars["--spacing-1"],
    maxBlockSize: "1.15em",
    overflow: "hidden",
    lineHeight: 1.15,
    fontSize: awbrnVars.text13,
    fontWeight: 650,
    opacity: 0.8,
  },
  // The kind is never cut: a Fire key above the foot has the width for the
  // longest whole at the narrowest phone, and only the parts after the kind
  // give way. The ellipsis is a last resort, never reached by a unit's kind.
  // A key whose tile leads is the exception: there the kind, the same on each
  // such key and drawn by the art, wraps out of sight first.
  dockTargetKind: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  dockTargetPart: {
    flexShrink: 0,
    whiteSpace: "nowrap",
  },
  // The figures keep their width; the target beside them gives way.
  forecastWide: {
    flexShrink: 0,
    marginInlineStart: "auto",
    inlineSize: "auto",
  },
  dockOrder: {
    minBlockSize: "56px",
  },
  // The height of the tile row and dock it stands in for elsewhere, so arming
  // and aiming never move the command under the thumb. It stands over a
  // phone's tab bar (`TabBar`), as the sheet it replaces did.
  dockFloating: {
    position: "fixed",
    insetInline: 0,
    insetBlockEnd: 0,
    zIndex: pageLayout.overTabBarLayer,
    minBlockSize: "calc(136px + env(safe-area-inset-bottom, 0px))",
  },
  dock: {
    animationName: {
      default: land,
      [pageLayout.reducedMotionMedia]: "none",
    },
    animationDuration: "90ms",
    animationTimingFunction: awbrnVars.easeStep,
    display: "flex",
    alignItems: "flex-end",
    // It fills the tile row and the dock it stands over, its rows at the foot.
    alignContent: "flex-end",
    flexGrow: 1,
    flexWrap: "wrap",
    gap: spacingVars["--spacing-2"],
    paddingBlock: awbrnVars.spacing2_5,
    paddingInline: spacingVars["--spacing-3"],
    paddingBlockEnd: `calc(${spacingVars["--spacing-3"]} + env(safe-area-inset-bottom, 0px))`,
    backgroundColor: awbrnVars.ink900,
    color: colorVars["--color-text-primary"],
    // The dock takes the keyboard without a ring when a finger opened it.
    outline: "none",
  },
  // One track no wider than the space beside the close key, which stands at
  // the foot. A Fire key above the foot reaches over the close key's column
  // (`dockOverClose`); past that, a Fire card's target line gives way
  // (`dockTargetOrder`) rather than run under it.
  dockRows: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacingVars["--spacing-2"],
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
  },
  dockRow: {
    minBlockSize: "52px",
    borderRadius: radiusVars["--radius-element"],
    borderBlockStartWidth: 0,
    backgroundColor: {
      default: awbrnVars.paperWell,
      ":focus": awbrnVars.markWash,
      ":active": awbrnVars.markWash,
    },
    fontSize: awbrnVars.text17,
  },
  // Outlined on the dock's own ground: red words do not read on a lighter one.
  dockDestructive: {
    backgroundColor: { default: "transparent", ":focus": awbrnVars.markWash },
    boxShadow: "inset 0 0 0 2px currentColor",
  },
  // The first order offered is the likely one, and the white key.
  dockLead: {
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.ink900,
    fontWeight: 850,
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${awbrnVars.ink900}`,
    },
    outlineOffset: "-5px",
  },
  // Three keys share a 360px row, so none can spare the caret's slot.
  dockKeyCompact: {
    paddingInlineEnd: awbrnVars.spacing2_5,
  },
  dockCancel: {
    flexShrink: 0,
    inlineSize: DOCK_CLOSE_SIZE,
    minInlineSize: DOCK_CLOSE_SIZE,
    blockSize: DOCK_CLOSE_SIZE,
    paddingInline: 0,
  },
  dockOverClose: {
    inlineSize: `calc(100% + ${DOCK_CLOSE_SIZE} + ${spacingVars["--spacing-2"]})`,
  },
  dockNotice: {
    flexBasis: "100%",
    margin: 0,
    color: awbrnVars.textOnInkSecondary,
    fontSize: awbrnVars.text13,
  },
  // An order that destroys something reads in the error color, so it is not
  // one more word in a list of words. Under the cursor it keeps the orange
  // fill every other row wears, and the name inverts to stay legible on it.
  rowDestructive: {
    color: {
      default: colorVars["--color-error"],
      ":focus": colorVars["--color-on-accent"],
    },
  },
  // The armed commit: Danger, filled now that the order is armed (it was
  // outlined in the list). It is the last press before a unit is gone, so the
  // cursor on it is a ring, not the wash every other row wears.
  rowCommit: {
    backgroundColor: colorVars["--color-error"],
    color: colorVars["--color-on-error"],
    outline: {
      default: "none",
      ":focus-visible": `2px solid ${focusVars["--focus-outline-color"]}`,
    },
    outlineOffset: "-4px",
  },
  dockHead: {
    flexBasis: "100%",
    margin: 0,
    color: awbrnVars.textOnInkStrong,
    fontSize: awbrnVars.text15,
    fontWeight: 750,
  },
  // The rule the list draws between rows is soft enough to walk past. This one
  // is the frame's own rule, so the last order is visibly apart from Wait
  // rather than the next line under it.
  rowSeparated: {
    borderBlockStartWidth: borderVars["--border-width"],
    borderBlockStartStyle: "solid",
    borderBlockStartColor: colorVars["--color-border-emphasized"],
  },
  heading: {
    fontSize: awbrnVars.text15,
    fontWeight: 750,
  },
  // Which tile this order acts on, when the order alone does not say.
  target: {
    flex: "0 0 auto",
    fontFamily: typographyVars["--font-family-code"],
    fontSize: textSizeVars["--font-size-sm"],
    letterSpacing: "0.06em",
    fontVariantNumeric: "tabular-nums",
    color: colorVars["--color-text-secondary"],
  },
});

/** The orders' name for assistive technology: whose orders they are. */
function ordersLabel(attacker: UnitBadge | undefined): string {
  return attacker ? `Orders for ${attacker.name}` : "Orders";
}
