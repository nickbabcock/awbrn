import type { ReactNode } from "react";
import { TileLine } from "#/components/TileInfoBar.tsx";
import type { GameRunner } from "#/engine/game_runner.ts";
import { WholeMapKey } from "#/matches/components/BoardControls.tsx";
import { InkIconKey } from "#/matches/components/MatchFrame.tsx";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { IconMore } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/**
 * A phone's keys over the corners of the board. Held sideways, the way back and the menu
 * stand at the armies' heads.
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
      <span className={css({ display: "flex", alignItems: "center" }, styles.corner, styles.back)}>
        {back}
        {day === null ? null : <b className={css(styles.day)}>Day {day}</b>}
      </span>
      <InkIconKey
        icon={IconMore}
        label="Match menu"
        onPress={onMenu}
        css={css.raw(matchKeyStyles.floating, styles.corner, styles.menu)}
      />
      {isReady ? (
        <div
          className={css(
            { display: "flex", alignItems: "center", gap: "2" },
            styles.corner,
            styles.foot,
            styles.lift,
          )}
          style={{ "--lift": lift }}
        >
          {lift > 0 ? null : (
            <div className={css(styles.tile)}>
              <TileLine onOpen={onTile} />
              {tileKeys}
            </div>
          )}
          <WholeMapKey runner={runner} css={matchKeyStyles.floating} />
        </div>
      ) : null}
    </>
  );
}

const styles = {
  corner: css.raw({ position: "absolute", zIndex: "2" }),
  back: css.raw({
    display: { base: "inline-flex", _sideways: "none" },
    insetBlockStart: "{spacing.2.5}",
    insetInlineStart: "{spacing.2.5}",
    paddingInlineEnd: "3",
    borderColor: "mark",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: "ink.900",
    color: "text",
  }),
  day: css.raw({ fontSize: "15", fontStretch: "112%", fontWeight: "850" }),
  menu: css.raw({
    display: { base: "inline-flex", _sideways: "none" },
    insetBlockStart: "{spacing.2.5}",
    insetInlineEnd: "{spacing.2.5}",
  }),
  // Its own room takes no press: a finger between the keys pans the board.
  lift: css.raw({ insetBlockEnd: "calc({spacing.2.5} + var(--lift) * 1px)" }),
  foot: css.raw({
    insetInline: "{spacing.2.5}",
    justifyContent: "flex-end",
    pointerEvents: "none",
  }),
  tile: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minInlineSize: "0",
    marginInlineEnd: "auto",
  }),
};
