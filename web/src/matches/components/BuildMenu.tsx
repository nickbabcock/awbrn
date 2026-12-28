import { Tooltip } from "#/ui/Tooltip.tsx";
import { uiAtlasSpriteStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import {
  BoardMenuShell,
  boardMenuStyles,
  followPointerCursor,
  type BoardMenuPresentation,
} from "#/matches/components/BoardMenu.tsx";
import { boardMenuLayout } from "#/matches/components/boardMenuLayout.ts";
import { menuClearance } from "#/matches/components/unload_orders.ts";
import { LAB_RULE, LabTag } from "#/matches/components/UnitRules.tsx";
import type { ProductionMenu } from "#/engine/store.ts";
import type { ProductionOption, ProductionSite, UnitKind } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

interface BuildMenuProps {
  /** Why the commands are inert, when they are. */
  disabledReason?: string;
  factionCode: string;
  funds: number | null;
  /** The sheet only: false while it leaves, when it takes no order. */
  isOpen?: boolean;
  menu: ProductionMenu;
  onBuild: (unit: UnitKind, site: ProductionSite) => void;
  onDismiss: () => void;
  /** Hands the keyboard back to the board once the menu has closed. */
  onRestoreFocus: () => void;
  presentation: BoardMenuPresentation;
}

export function BuildMenu({
  disabledReason,
  factionCode,
  funds,
  isOpen = true,
  menu: { anchor, options, site },
  onBuild,
  onDismiss,
  onRestoreFocus,
  presentation,
}: BuildMenuProps) {
  return (
    <BoardMenuShell
      anchor={anchor ?? null}
      anchorClearance={menuClearance}
      anchorTile={site}
      isOpen={isOpen}
      label={`Build at ${facilityLabel(site)}${funds === null ? "" : `, ${funds.toLocaleString("en-US")} to spend`}`}
      onDismiss={onDismiss}
      onRestoreFocus={onRestoreFocus}
      presentation={presentation}
    >
      {({ isSheet, spriteScale }) => (
        <BuildMenuBody
          disabledReason={disabledReason}
          factionCode={factionCode}
          funds={funds}
          isSheet={isSheet}
          onBuild={(unit) => {
            if (isOpen) onBuild(unit, site);
          }}
          options={options}
          spriteScale={spriteScale}
        />
      )}
    </BoardMenuShell>
  );
}

/**
 * The readout and the orders, shared by both presentations.
 *
 * Only the sprite scale and the row height differ between a menu read at arm's
 * length with a mouse and one pressed with a thumb; the content, the order, and
 * the wording are the same command in both.
 */
function BuildMenuBody({
  disabledReason,
  factionCode,
  funds,
  isSheet,
  onBuild,
  options,
  spriteScale,
}: {
  disabledReason?: string;
  factionCode: string;
  funds: number | null;
  isSheet: boolean;
  onBuild: (unit: UnitKind) => void;
  options: ProductionOption[];
  spriteScale: 1 | 2;
}) {
  return (
    <div
      data-army={factionCode}
      className={css({ display: "flex", flexDirection: "column", gap: "0" }, boardMenuStyles.body, {
        backgroundColor: "army.wash",
        color: "army.text",
      })}
    >
      {/* On a board, the army's side has the funds already. */}
      {isSheet ? (
        <div
          data-army={factionCode}
          className={css(
            { display: "flex", alignItems: "center", gap: "3", flexWrap: "wrap" },
            boardMenuStyles.header,
            styles.header,
            { backgroundColor: "army.accent", color: "army.on" },
            styles.sheetHeader,
          )}
        >
          <FundsLine funds={funds} />
        </div>
      ) : null}

      {options.length === 0 ? (
        <div
          className={css({
            display: "flex",
            flexDirection: "column",
            gap: "0",
            paddingInline: "3",
            paddingBlock: "3",
          })}
        >
          <span className={css(styles.empty)}>Nothing can be built here.</span>
        </div>
      ) : (
        <div
          className={css(
            { display: "flex", flexDirection: "column", gap: "0" },
            isSheet ? undefined : [boardMenuStyles.list, styles.listCap],
          )}
        >
          {options.map((option) =>
            option.labLocked ? (
              <LockedBuildRow
                factionCode={factionCode}
                key={option.unit}
                option={option}
                spriteScale={spriteScale}
              />
            ) : (
              <BuildRow
                factionCode={factionCode}
                disabledReason={disabledReason}
                isAffordable={funds === null ? option.affordable : option.cost <= funds}
                key={option.unit}
                onBuild={onBuild}
                option={option}
                spriteScale={spriteScale}
              />
            ),
          )}
        </div>
      )}

      {disabledReason === undefined ? null : (
        <div
          className={css(
            {
              display: "flex",
              flexDirection: "column",
              gap: "0",
              paddingInline: "3",
              paddingBlock: "2",
            },
            boardMenuStyles.notice,
          )}
        >
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            {disabledReason}
          </span>
        </div>
      )}
    </div>
  );
}

/** What there is to spend. */
function FundsLine({ funds }: { funds: number | null }) {
  const coinStyle = uiAtlasSpriteStyle("Coin.png", 2);

  return (
    <div className={css(styles.fundsLine)}>
      <span aria-hidden="true" style={coinStyle ?? undefined} className={css(styles.coin)} />
      <span className={css(styles.funds)}>
        <VisuallyHidden>Funds</VisuallyHidden>
        {funds === null ? "--" : funds.toLocaleString("en-US")}
      </span>
    </div>
  );
}

/**
 * One order: the unit as the army will build it, its name, and its price.
 *
 * The sprite is the army's own, so the list reads as this player's roster
 * rather than as a catalog.
 */
function BuildRow({
  disabledReason,
  factionCode,
  isAffordable,
  onBuild,
  option,
  spriteScale,
}: {
  disabledReason?: string;
  factionCode: string;
  /** By the funds now, which can change while the menu is open. */
  isAffordable: boolean;
  onBuild: (unit: UnitKind) => void;
  option: ProductionOption;
  spriteScale: 1 | 2;
}) {
  const spriteStyle = unitSpriteStyle(option.unit, factionCode, 2);
  const isEnabled = disabledReason === undefined;

  return (
    <button
      disabled={!isEnabled || !isAffordable}
      aria-label={
        isAffordable
          ? undefined
          : `${option.name}, ${option.cost.toLocaleString("en-US")}, more than your funds`
      }
      onClick={() => onBuild(option.unit)}
      // The cursor follows the pointer rather than doubling it: entering a row
      // moves the one cursor there, so hover and keyboard never light two rows.
      onPointerMove={followPointerCursor}
      title={disabledReason}
      type="button"
      className={css(
        boardMenuStyles.row,
        styles.row,
        spriteScale === 2 && boardMenuStyles.rowSpacious,
        !isEnabled && boardMenuStyles.rowInert,
        !isAffordable && styles.rowUnaffordable,
      )}
    >
      <span
        aria-hidden="true"
        style={spriteStyle ?? undefined}
        className={css(boardMenuStyles.sprite, !isAffordable && styles.spriteOff)}
      />
      <span className={css(boardMenuStyles.rowName)}>{option.name}</span>
      <span className={css({ display: "flex", flexDirection: "column" }, styles.rowCost)}>
        <VisuallyHidden>costs</VisuallyHidden>
        {option.cost.toLocaleString("en-US")}
      </span>
    </button>
  );
}

/**
 * A Lab unit the player cannot build until they own a Lab: the reward of a
 * capture, in view where it is spent. It stays focusable and tappable, which
 * is how its tooltip names the rule.
 */
function LockedBuildRow({
  factionCode,
  option,
  spriteScale,
}: {
  factionCode: string;
  option: ProductionOption;
  spriteScale: 1 | 2;
}) {
  const spriteStyle = unitSpriteStyle(option.unit, factionCode, 2);
  return (
    <Tooltip content={LAB_RULE} opensOnPress placement="right">
      <button
        aria-disabled="true"
        aria-label={`${option.name}, ${option.cost.toLocaleString("en-US")}`}
        onPointerMove={followPointerCursor}
        type="button"
        className={css(
          boardMenuStyles.row,
          styles.row,
          spriteScale === 2 && boardMenuStyles.rowSpacious,
          styles.rowLocked,
        )}
      >
        <span
          aria-hidden="true"
          style={spriteStyle ?? undefined}
          className={css(boardMenuStyles.sprite, styles.spriteOff)}
        />
        <span className={css(styles.lockedName)}>
          <span className={css(boardMenuStyles.rowName)}>{option.name}</span>
          <LabTag isLocked />
        </span>
        <span className={css({ display: "flex", flexDirection: "column" }, styles.rowCost)}>
          {option.cost.toLocaleString("en-US")}
        </span>
      </button>
    </Tooltip>
  );
}

/** "Base", "Airport", "Port" — the facility as the game names it. */
function facilityLabel(site: ProductionSite): string {
  return site.facility
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

const styles = {
  header: css.raw({ rowGap: "1" }),
  sheetHeader: css.raw({ paddingInlineEnd: "[56px]", minBlockSize: "56px" }),
  fundsLine: css.raw({ display: "flex", alignItems: "center", gap: "2", flex: "0 0 auto" }),
  coin: css.raw({ display: "block", flex: "0 0 auto" }),
  funds: css.raw({
    textStyle: "label",
    color: "inherit",
    fontSize: "22",
    fontStretch: "62%",
    fontWeight: "900",
    fontVariantNumeric: "tabular-nums",
  }),
  listCap: css.raw({ maxBlockSize: boardMenuLayout.buildListMaxBlockSize }),
  row: css.raw({
    display: "grid",
    gridTemplateColumns: "34px minmax(0, 1fr) auto",
    gap: "2.5",
    minBlockSize: "44px",
    paddingBlock: "0",
    paddingInlineStart: "3.5",
    borderBlockStartWidth: { base: "0", _firstChild: "0" },
    backgroundColor: {
      base: "transparent",
      _hover: "[rgb(255 255 255 / 0.16)]",
      _focus: "[rgb(255 255 255 / 0.16)]",
      _active: "[rgb(255 255 255 / 0.16)]",
    },
    color: "inherit",
  }),
  rowUnaffordable: css.raw({ cursor: "not-allowed", opacity: "0.72" }),
  rowLocked: css.raw({ cursor: "default", opacity: "0.72" }),
  lockedName: css.raw({
    display: "flex",
    flexDirection: "column",
    alignItems: "start",
    gap: "1",
    paddingBlock: "1.5",
  }),
  spriteOff: css.raw({ filter: "grayscale(1) opacity(0.55)" }),
  rowCost: css.raw({
    display: "grid",
    justifyItems: "end",
    fontSize: "20",
    fontStretch: "62%",
    fontWeight: "900",
    fontVariantNumeric: "tabular-nums",
    lineHeight: "1.05",
  }),
  empty: css.raw({
    textStyle: "supporting",
    color: "text.secondary",
    padding: "3",
    borderWidth: "1px",
    borderStyle: "dashed",
    borderColor: "rule.strong",
    backgroundColor: "paper.well",
  }),
};
