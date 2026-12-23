import { HStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { TileLine } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { FirstTouchHint, WholeMapKey } from "#/matches/components/BoardControls.tsx";
import { InkIconKey } from "#/matches/components/MatchFrame.tsx";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { IconMore } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

/**
 * A phone's keys over the corners of the board: the way back with the day,
 * the menu, the tile under the finger, and the whole map. Held sideways, the
 * first two stand at the armies' heads.
 */
export function PhoneBoardKeys({
  back,
  day,
  isReady,
  lift = 0,
  onMenu,
  onTile,
  runner,
  tileKeys,
}: {
  back: ReactNode;
  day: number | null;
  /** The board is up, so there is a tile to read and a map to open. */
  isReady: boolean;
  /** How far the board's foot is covered, in pixels: the map key stands above that, alone. */
  lift?: number;
  onMenu: () => void;
  onTile: () => void;
  runner: GameRunner;
  /** What the tile under the finger brings (a Lab's units). */
  tileKeys?: ReactNode;
}) {
  return (
    <>
      <HStack align="center" as="span" xstyle={[styles.corner, styles.back]}>
        {back}
        {day === null ? null : <b {...stylex.props(styles.day)}>Day {day}</b>}
      </HStack>
      <InkIconKey
        icon={IconMore}
        label="Match menu"
        onPress={onMenu}
        xstyle={[matchKeyStyles.floating, styles.corner, styles.menu]}
      />
      {isReady ? (
        <HStack align="center" gap={2} xstyle={[styles.corner, styles.foot, styles.lift(lift)]}>
          {lift > 0 ? null : (
            <HStack align="center" gap={2} xstyle={styles.tile}>
              <FirstTouchHint>
                <TileLine onOpen={onTile} />
              </FirstTouchHint>
              {tileKeys}
            </HStack>
          )}
          <WholeMapKey runner={runner} xstyle={matchKeyStyles.floating} />
        </HStack>
      ) : null}
    </>
  );
}

const EDGE = awbrnVars.spacing2_5;
const upright = { default: "inline-flex", [pageLayout.sidewaysMedia]: "none" } as const;

const styles = stylex.create({
  corner: {
    position: "absolute",
    zIndex: 2,
  },
  back: {
    display: upright,
    insetBlockStart: EDGE,
    insetInlineStart: EDGE,
    paddingInlineEnd: "12px",
    borderColor: awbrnVars.mark,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  day: {
    fontSize: "15px",
    fontStretch: "112%",
    fontWeight: 850,
  },
  menu: {
    display: upright,
    insetBlockStart: EDGE,
    insetInlineEnd: EDGE,
  },
  // Its own room takes no press: a finger between the keys pans the board.
  lift: (pixels: number) => ({
    insetBlockEnd: `calc(${EDGE} + ${pixels}px)`,
  }),
  foot: {
    insetInline: EDGE,
    justifyContent: "flex-end",
    pointerEvents: "none",
  },
  tile: {
    minInlineSize: 0,
    marginInlineEnd: "auto",
  },
});
