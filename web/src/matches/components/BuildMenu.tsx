import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { uiAtlasSpriteStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import {
  BoardMenuShell,
  boardMenuStyles,
  followPointerCursor,
  type BoardMenuPresentation,
} from "#/matches/components/BoardMenu.tsx";
import { boardMenuLayout } from "#/matches/components/boardMenuLayout.stylex.ts";
import { menuClearance } from "#/matches/components/unload_orders.ts";
import { LAB_RULE, LabTag } from "#/matches/components/UnitRules.tsx";
import type { ProductionMenu } from "#/engine/store.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { ProductionOption, ProductionSite, UnitKind } from "#/wasm/awbrn_wasm.js";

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
    <VStack
      gap={0}
      xstyle={[
        boardMenuStyles.body,
        styles.ground(factionColorVar(factionCode, "wash"), factionColorVar(factionCode, "text")),
      ]}
    >
      {/* On a board, the army's side has the funds already. */}
      {isSheet ? (
        <HStack
          align="center"
          gap={3}
          wrap="wrap"
          xstyle={[
            boardMenuStyles.header,
            styles.header,
            styles.ground(
              factionColorVar(factionCode, "accent"),
              factionColorVar(factionCode, "on"),
            ),
            styles.sheetHeader,
          ]}
        >
          <FundsLine funds={funds} />
        </HStack>
      ) : null}

      {options.length === 0 ? (
        <VStack gap={0} paddingBlock={3} paddingInline={3}>
          <Text color="secondary" type="supporting" xstyle={styles.empty}>
            Nothing can be built here.
          </Text>
        </VStack>
      ) : (
        <VStack gap={0} xstyle={isSheet ? undefined : [boardMenuStyles.list, styles.listCap]}>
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
        </VStack>
      )}

      {disabledReason === undefined ? null : (
        <VStack gap={0} paddingBlock={2} paddingInline={3} xstyle={boardMenuStyles.notice}>
          <Text color="secondary" type="supporting">
            {disabledReason}
          </Text>
        </VStack>
      )}
    </VStack>
  );
}

/** What there is to spend. */
function FundsLine({ funds }: { funds: number | null }) {
  const coinStyle = uiAtlasSpriteStyle("Coin.png", 2);

  return (
    <HStack align="center" gap={2} xstyle={styles.fundsLine}>
      {/* Raw span: an inline atlas crop, which no Astryx component takes. */}
      <span aria-hidden="true" style={coinStyle ?? undefined} {...stylex.props(styles.coin)} />
      <Text type="label" xstyle={styles.funds}>
        <VisuallyHidden>Funds</VisuallyHidden>
        {funds === null ? "--" : funds.toLocaleString("en-US")}
      </Text>
    </HStack>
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
      {...stylex.props(
        boardMenuStyles.row,
        styles.row,
        spriteScale === 2 && boardMenuStyles.rowSpacious,
        !isEnabled && boardMenuStyles.rowInert,
        !isAffordable && styles.rowUnaffordable,
      )}
    >
      {/* Raw span: an inline atlas crop, which no Astryx component takes. */}
      <span
        aria-hidden="true"
        style={spriteStyle ?? undefined}
        {...stylex.props(boardMenuStyles.sprite, !isAffordable && styles.spriteOff)}
      />
      <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
        {option.name}
      </Text>
      <Stack as="span" xstyle={styles.rowCost}>
        <VisuallyHidden>costs</VisuallyHidden>
        {option.cost.toLocaleString("en-US")}
      </Stack>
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
    <Tooltip content={LAB_RULE} focusTrigger="always" placement="end" touchTrigger="tap">
      <button
        aria-disabled="true"
        aria-label={`${option.name}, ${option.cost.toLocaleString("en-US")}`}
        onPointerMove={followPointerCursor}
        type="button"
        {...stylex.props(
          boardMenuStyles.row,
          styles.row,
          spriteScale === 2 && boardMenuStyles.rowSpacious,
          styles.rowLocked,
        )}
      >
        {/* Raw span: an inline atlas crop, which no Astryx component takes. */}
        <span
          aria-hidden="true"
          style={spriteStyle ?? undefined}
          {...stylex.props(boardMenuStyles.sprite, styles.spriteOff)}
        />
        <VStack as="span" xstyle={styles.lockedName}>
          <Text color="inherit" type="inherit" xstyle={boardMenuStyles.rowName}>
            {option.name}
          </Text>
          <LabTag isLocked />
        </VStack>
        <Stack as="span" xstyle={styles.rowCost}>
          {option.cost.toLocaleString("en-US")}
        </Stack>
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

/** The row under the cursor, on the army's ground. */
const LIT = "rgb(255 255 255 / 0.16)";

const styles = stylex.create({
  // The army's own ground, on which every word of the menu is set.
  ground: (ground: string, text: string) => ({
    backgroundColor: ground,
    color: text,
  }),
  header: {
    rowGap: spacingVars["--spacing-1"],
  },
  sheetHeader: {
    paddingInlineEnd: "56px",
    minBlockSize: "56px",
  },
  fundsLine: {
    flex: "0 0 auto",
  },
  coin: {
    display: "block",
    flex: "0 0 auto",
  },
  funds: {
    color: "inherit",
    fontSize: "22px",
    fontStretch: "62%",
    fontWeight: 900,
    fontVariantNumeric: "tabular-nums",
  },
  listCap: {
    maxBlockSize: boardMenuLayout.buildListMaxBlockSize,
  },
  row: {
    display: "grid",
    gridTemplateColumns: "34px minmax(0, 1fr) auto",
    gap: awbrnVars.spacing2_5,
    minBlockSize: "44px",
    paddingBlock: 0,
    paddingInlineStart: awbrnVars.spacing3_5,
    borderBlockStartWidth: 0,
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: LIT },
      ":focus": LIT,
      ":active": LIT,
    },
    color: "inherit",
  },
  rowUnaffordable: {
    cursor: "not-allowed",
    opacity: 0.72,
  },
  rowLocked: {
    cursor: "default",
    opacity: 0.72,
  },
  lockedName: {
    alignItems: "start",
    gap: spacingVars["--spacing-1"],
    paddingBlock: spacingVars["--spacing-1-5"],
  },
  spriteOff: {
    filter: "grayscale(1) opacity(0.55)",
  },
  rowCost: {
    display: "grid",
    justifyItems: "end",
    fontSize: "20px",
    fontStretch: "62%",
    fontWeight: 900,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1.05,
  },
  empty: {
    padding: spacingVars["--spacing-3"],
    borderWidth: borderVars["--border-width"],
    borderStyle: "dashed",
    borderColor: awbrnVars.ruleStrong,
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.paperWell,
  },
});
