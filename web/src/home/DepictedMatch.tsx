import { Icon } from "@astryxdesign/core/Icon";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { getFactionByCode } from "#/factions.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import type { ArmyView } from "#/matches/components/Armies.tsx";
import { EndTurnKey } from "#/matches/components/EndTurn.tsx";
import { DockRow, InkIconKey } from "#/matches/components/MatchFrame.tsx";
import { GoKey, matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { DockPowerKey, DockSlots, PhoneDock } from "#/matches/components/PhoneDock.tsx";
import { Scoreline } from "#/matches/components/Scoreline.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { IconBack, IconWholeMap } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { IdleUnit, PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { DepictedBoard, useDepiction } from "./DepictedBoard.tsx";

const noop = () => {};

/** A star of CO power, as the game counts funds into it. */
const STAR = 9000;

/**
 * The phone match screen as a picture, drawn by the match's own parts. It is
 * inert, so a swipe over it scrolls the page.
 */
export function DepictedMatch({ map }: { map: MapCatalogEntry }) {
  const { factionCodes, skirmish } = useDepiction(map);
  const views: ArmyView[] = [
    {
      army: {
        entry: rosterEntry({
          coKey: "sami",
          coName: "Sami",
          factionCode: factionCodes[0],
          funds: 9200,
          playerId: 0,
          charge: 3.6 * STAR,
          copStars: 3,
          scopStars: 8,
        }),
        hasLiveStats: true,
        isActive: true,
        name: "Ash",
        userId: null,
      },
      clock: { isRunning: true, label: "3m 42s left", pressure: "low", value: "3:42" },
      isViewer: true,
    },
    {
      army: {
        entry: rosterEntry({
          coKey: "max",
          coName: "Max",
          factionCode: factionCodes[1],
          funds: 2400,
          playerId: 1,
          charge: 2.2 * STAR,
          copStars: 3,
          scopStars: 6,
        }),
        hasLiveStats: true,
        isActive: false,
        name: "Hard CPU",
        userId: null,
      },
      clock: { isRunning: false, label: "6m 58s left", pressure: "steady", value: "6:58" },
      isViewer: false,
    },
  ];

  const [near, far] = views;
  return (
    <figure
      aria-label={`${map.name} on a phone, day 9`}
      role="img"
      {...stylex.props(styles.figure)}
    >
      <VStack gap={0} inert xstyle={styles.screen}>
        <Scoreline flanks={{ near: near!, far: far!, others: [] }} onOpen={noop} />
        <VStack xstyle={styles.board}>
          <DepictedBoard factionCodes={factionCodes} map={map} skirmish={skirmish} />
          <HStack align="center" as="span" xstyle={styles.day}>
            <Icon icon={IconBack} size="lg" />
            Day 9
          </HStack>
          <InkIconKey
            icon={IconWholeMap}
            label="Whole map"
            onPress={noop}
            xstyle={[matchKeyStyles.floating, styles.wholeMap]}
          />
        </VStack>
        <PhoneDock factionCode={factionCodes[0]}>
          <DockRow>
            <DockSlots
              end={
                <EndTurnKey
                  factionCode={factionCodes[0]}
                  isDisabled={false}
                  isLoading={false}
                  isSpent={false}
                  onPress={noop}
                  readiness={{ freeSites: 1, idle: IDLE }}
                  size="dock"
                />
              }
              main={<GoKey label="Next unit" onPress={noop} />}
              middle={<DockPowerKey entry={near!.army.entry} onOpen={noop} />}
            />
          </DockRow>
        </PhoneDock>
      </VStack>
    </figure>
  );
}

const IDLE: IdleUnit[] = [
  { unit: "tank", x: 0, y: 0 },
  { unit: "infantry", x: 1, y: 0 },
];

/** One army as the engine would report it, for a depicted plate. */
function rosterEntry({
  charge,
  coKey,
  coName,
  copStars,
  factionCode,
  funds,
  playerId,
  scopStars,
}: {
  charge: number;
  coKey: string;
  coName: string;
  copStars: number;
  factionCode: string;
  funds: number;
  playerId: number;
  scopStars: number;
}): PlayerRosterEntry {
  const factionName = getFactionByCode(factionCode)?.displayName ?? factionCode;
  return {
    playerId,
    userId: playerId,
    turnOrder: playerId,
    team: undefined,
    eliminated: false,
    actualFactionCode: factionCode,
    actualFactionName: factionName,
    displayFactionCode: factionCode,
    displayFactionName: factionName,
    factionCode,
    factionName,
    coKey,
    coName,
    tagCoKey: undefined,
    tagCoName: undefined,
    powerCharge: charge,
    copCost: copStars * STAR,
    scopCost: scopStars * STAR,
    powerStarCharge: STAR,
    activePower: undefined,
    stats: {
      funds,
      unitCount: 12,
      unitValue: undefined,
      income: undefined,
      properties: undefined,
      comTowers: undefined,
      labs: undefined,
    },
  };
}

const styles = stylex.create({
  figure: {
    margin: 0,
    inlineSize: {
      default: "390px",
      [pageLayout.phoneMedia]: "100%",
    },
    userSelect: "none",
    WebkitUserSelect: "none",
    cursor: "default",
  },
  screen: {
    display: "grid",
    gridTemplateRows: "auto minmax(0, 1fr) auto",
    blockSize: {
      default: "748px",
      [pageLayout.phoneMedia]: "560px",
    },
    overflow: "hidden",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
    boxShadow: awbrnVars.shadowBoard,
  },
  board: {
    position: "relative",
    minBlockSize: 0,
  },
  day: {
    position: "absolute",
    insetBlockStart: "10px",
    insetInlineStart: "10px",
    gap: "4px",
    blockSize: "44px",
    paddingInline: "8px 12px",
    borderColor: awbrnVars.mark,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    fontSize: "15px",
    fontStretch: "112%",
    fontWeight: 850,
  },
  wholeMap: {
    position: "absolute",
    insetBlockEnd: "10px",
    insetInlineEnd: "10px",
  },
});
