import { Dialog } from "@ark-ui/react/dialog";
import { useMediaQuery } from "#/ui/useMediaQuery.ts";
import { useState } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { standingHeight } from "#/components/co_full_art.ts";
import { useGameStore } from "#/engine/store.ts";
import { ArmyFace } from "#/matches/components/Armies.tsx";
import { Ground } from "#/matches/components/Ground.tsx";
import {
  FRONT_LAG,
  frontTile,
  type FrontArea,
  type FrontSide,
} from "#/matches/components/moving_front.ts";
import { TeamTag } from "#/matches/components/Teams.tsx";
import { callNameOf, type MatchArmy } from "#/matches/match_armies.ts";
import { matchVerdict } from "#/matches/match_headline.ts";
import { formatSeatResultReason } from "#/matches/match_history.ts";
import type { MatchResults, SeatResult } from "#/matches/match_protocol.ts";
import { teamFromId } from "#/matches/teams.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { useRatingChange } from "#/players/rating_changes.ts";
import { RouterButton } from "#/ui/links.tsx";
import { Button } from "#/ui/Button.tsx";
import { Layer } from "#/ui/Layer.tsx";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { css } from "#styled/css";

/** How long the winner's ground takes to cover the screen. */
const TAKING_MS = 700;
/** Room over the commander's head, for the hair a phone would cut. */
const HEAD_ROOM = 8;

/**
 * How a match ended: the winner's ground takes the whole screen, from the
 * side their army stands on, and stays. It is the same for the army that
 * lost, whose screen is taken from it.
 *
 * Any press finishes the front at once. The way back to the final board is a
 * key beside Watch replay, and Escape.
 *
 * The rating does not wait for the result: it is applied after the match by
 * the pool that owns it and announced on the player's own socket, so a rated
 * match holds its line from the start and the figures fill in when they land.
 */
export function MatchOverDialog({
  armies,
  isOpen,
  isRated,
  matchId,
  nearSeat,
  onOpenChange,
  onWatchReplay,
  results,
  viewerSlotIndex,
}: {
  armies: MatchArmy[];
  isOpen: boolean;
  /** Whether the result moves ratings, so the line is held for the figures. */
  isRated: boolean;
  matchId: string;
  /** The seat on the near side of the board, whose ground comes from there. */
  nearSeat: number | null;
  onOpenChange: (isOpen: boolean) => void;
  onWatchReplay: () => void;
  results: MatchResults;
  /** The viewer's own seat, or null when they only watched or hold several. */
  viewerSlotIndex: number | null;
}) {
  const isStill = useMediaQuery("(prefers-reduced-motion: reduce)");
  const ratingChange = useRatingChange(matchId);
  // What it is drawn for is measured as it opens. A resize after that finds
  // the ground whole.
  const [area, setArea] = useState<FrontArea | null>(null);
  if (isOpen && area === null) {
    setArea({
      width: window.innerWidth,
      height: window.innerHeight,
      tile: frontTile(useGameStore.getState().boardView?.scale ?? null),
    });
  }

  const armyOf = (slot: number) =>
    armies.find((candidate) => candidate.entry.playerId === slot) ?? null;
  const nameOf = (slot: number) => callNameOf(armies, slot) ?? `Seat ${slot + 1}`;
  const seats = [...results.seats].sort((left, right) => left.placement - right.placement);
  const viewerSeat = seats.find((seat) => seat.slotIndex === viewerSlotIndex) ?? null;
  const verdict = matchVerdict(seats, viewerSlotIndex, nameOf);
  // A side's letter stays on its line.
  const title = verdict.title.replace(/^Team /, "Team\u00a0");
  const winner = verdict.winnerSlot === null ? null : armyOf(verdict.winnerSlot);
  const side: FrontSide = winner === null || winner.entry.playerId === nearSeat ? "near" : "far";
  // Of two armies, the picture and the headline tell who won: what is left to
  // say is how the other lost, and to whoever lost, not even who.
  const isDuel = seats.length === 2 && winner !== null;
  const isOwnLoss = isDuel && viewerSeat?.outcome === "loss";
  const told = isOwnLoss ? [] : isDuel ? seats.filter((seat) => seat.outcome === "loss") : seats;
  const viewerTeam = teamFromId(viewerSeat?.teamId);

  // The width of the headline in its own letter heights: whole on a wide
  // screen when it is short, else on two lines.
  const letters = Math.max(
    Math.ceil(title.length / 2),
    ...title.split(" ").map((word) => word.length),
  );
  const wideLetters = title.length <= 9 ? title.length : letters;
  const content = (
    <div className={css(styles.stage)}>
      <div
        className={css(
          styles.say,
          winner !== null && side === "far" && styles.sayFar,
          !isDuel && styles.sayAll,
          winner === null && styles.sayAlone,
        )}
      >
        <Dialog.Title asChild>
          <h2
            data-autofocus
            tabIndex={-1}
            className={css(styles.title, styles.titleSize)}
            style={{ "--wide": wideLetters * 0.74, "--narrow": letters * 0.74 }}
          >
            {title}
          </h2>
        </Dialog.Title>
        {isOwnLoss ? (
          <p className={css(styles.reason)}>{reasonLabel(viewerSeat)}</p>
        ) : (
          <ul className={css(styles.seats)}>
            {told.map((seat) => {
              const army = armyOf(seat.slotIndex);
              const team = teamFromId(seat.teamId);
              return (
                <li key={seat.slotIndex} className={css(styles.seat)}>
                  {army ? <ArmyFace entry={army.entry} /> : null}
                  <b>
                    {army?.userId ? (
                      <PlayerLink userId={army.userId}>{nameOf(seat.slotIndex)}</PlayerLink>
                    ) : (
                      nameOf(seat.slotIndex)
                    )}
                  </b>
                  {team === null ? null : (
                    <TeamTag isMine={team === viewerTeam} onInk size={18} team={team} />
                  )}
                  <span>{reasonLabel(seat) || (seat.outcome === "win" ? "Won" : null)}</span>
                </li>
              );
            })}
          </ul>
        )}
        {viewerSeat && isRated ? (
          <span
            aria-busy={ratingChange ? undefined : true}
            aria-label="Rating"
            role="group"
            className={css(styles.rating)}
          >
            {ratingChange ? (
              <>
                <b>{Math.round(ratingChange.ratingAfter)}</b>
                <span className={css(styles.delta)}>
                  {formatDelta(ratingChange.ratingAfter - ratingChange.ratingBefore)}
                </span>
              </>
            ) : null}
          </span>
        ) : null}
      </div>
      {winner ? (
        <div
          aria-hidden="true"
          className={css(styles.stand, styles.standing, side === "far" && styles.standFar)}
          style={{ "--height": HEAD_ROOM + standingHeight(winner.entry.coKey) }}
        >
          <CoArt
            coKey={winner.entry.coKey}
            facing={side === "near" ? "right" : "left"}
            x="50%"
            y={HEAD_ROOM}
          />
        </div>
      ) : null}
      <footer className={css(styles.keys)}>
        <RouterButton
          label="Home"
          to="/"
          variant="primary"
          css={css.raw(styles.key, styles.home)}
        />
        <Button label="Watch replay" onClick={onWatchReplay} variant="secondary" css={styles.key} />
        <Button
          label="Final board"
          onClick={() => onOpenChange(false)}
          variant="secondary"
          css={styles.key}
        />
      </footer>
    </div>
  );

  useBackCloses(isOpen, () => onOpenChange(false));
  return (
    <Dialog.Root
      lazyMount
      onOpenChange={({ open }) => onOpenChange(open)}
      open={isOpen}
      unmountOnExit
    >
      <Layer>
        <Dialog.Content className={css(styles.dialog)}>
          {area === null ? null : (
            <Ground
              factionCode={winner?.entry.displayFactionCode ?? null}
              key={isStill ? "still" : "moving"}
              motion={{
                area,
                endsWhole: true,
                lastsMs: TAKING_MS,
                side,
                stops: isStill
                  ? []
                  : [
                      { at: 0, front: 0 },
                      { at: 1, front: Math.ceil(area.width / area.tile) + FRONT_LAG + 2 },
                    ],
              }}
              onMotion={finishOnPress}
            >
              {content}
            </Ground>
          )}
        </Dialog.Content>
      </Layer>
    </Dialog.Root>
  );
}

/** The next press ends the front where it was going. */
function finishOnPress(running: Animation[]) {
  const last = running.at(-1);
  if (last === undefined) return;
  const pressed = new AbortController();
  const finish = () => {
    pressed.abort();
    for (const animation of running) animation.finish();
  };
  window.addEventListener("keydown", finish, { capture: true, signal: pressed.signal });
  window.addEventListener("pointerdown", finish, { capture: true, signal: pressed.signal });
  last.onfinish = () => pressed.abort();
  last.oncancel = () => pressed.abort();
}

/** Why this seat ended where it did, or nothing where the match does not say. */
function reasonLabel(seat: SeatResult | null): string {
  return seat?.reason ? formatSeatResultReason(seat.outcome, seat.reason) : "";
}

function formatDelta(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}` : String(rounded);
}

const styles = {
  // The screen is the ground's to cover: until it has, the match shows.
  dialog: css.raw({
    position: "fixed",
    inset: "0",
    zIndex: "50",
    overflow: "hidden",
    color: "text",
    outlineStyle: "none",
    animationDuration: "90ms",
    animationName: { _closed: "vanish", _reducedMotion: { _closed: "none" } },
    animationTimingFunction: "step",
  }),
  // A phone puts the words over the commander, who gets the room they leave.
  stage: css.raw({
    position: "absolute",
    inset: "0",
    display: { base: "block", _upright: "flex" },
    flexDirection: "column",
  }),
  stand: css.raw({
    display: "flex",
    flexDirection: "column",
    position: { base: "absolute", _upright: "relative" },
    left: { base: "0", _upright: "auto" },
    flex: { base: "none", _upright: "1 1 0" },
    inlineSize: { base: "40%", _upright: "100%" },
    minBlockSize: "0",
    overflow: { base: "visible", _upright: "hidden" },
  }),
  // On the row of keys, or cut by it where the screen is short.
  standing: css.raw({
    top: { base: "[max(64px, calc(100% - 80px - var(--height) * 1px))]", _upright: "auto" },
  }),
  standFar: css.raw({ left: { base: "60%", _upright: "auto" } }),
  say: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: { base: "absolute", _upright: "static" },
    left: "38%",
    right: "4%",
    top: { base: "24%", _sideways: "12%" },
    paddingInline: { base: "0", _upright: "4.5" },
    paddingBlockStart: { base: "0", _upright: "[calc(28px + env(safe-area-inset-top, 0px))]" },
    maxBlockSize: { base: "calc(76% - 100px)", _upright: "none", _sideways: "calc(88% - 90px)" },
  }),
  sayFar: css.raw({ left: "4%", right: "38%" }),
  // A row for every army needs the height.
  sayAll: css.raw({
    top: { base: "7%", _sideways: "4%" },
    maxBlockSize: { base: "calc(93% - 100px)", _upright: "none", _sideways: "calc(96% - 90px)" },
  }),
  // After a draw no commander stands beside the words, or holds a phone's keys
  // at its foot.
  sayAlone: css.raw({ left: "4%", flexGrow: "1" }),
  title: css.raw({
    margin: "0",
    color: "inherit",
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.03em",
    lineHeight: "0.92",
    outline: "none",
  }),
  titleSize: css.raw({
    fontSize: {
      base: "[min(170px, calc(56vw / var(--wide)))]",
      _upright: "[min(104px, calc((100vw - 36px) / var(--narrow)))]",
      _sideways: "[min(76px, calc(56vw / var(--wide)))]",
    },
  }),
  reason: css.raw({
    margin: "0",
    color: "inherit",
    marginBlockStart: { base: "4.5", _upright: "2.5" },
    fontSize: { base: "[28px]", _upright: "20" },
    fontWeight: "750",
    lineHeight: "1.1",
  }),
  seats: css.raw({
    display: "grid",
    justifyContent: "start",
    gap: { base: "1", _upright: "0" },
    minBlockSize: "0",
    overflowY: "auto",
    margin: "0",
    marginBlockStart: { base: "4.5", _upright: "2" },
    paddingBlock: "1",
    paddingInline: "0",
    fontSize: { base: "[19px]", _upright: "16" },
    listStyle: "none",
  }),
  seat: css.raw({ display: "flex", alignItems: "center", gap: "3", minBlockSize: "44px" }),
  // One height whether the figures are in or still on their way.
  rating: css.raw({
    textStyle: "figure",
    display: "flex",
    alignItems: "baseline",
    gap: "3",
    minBlockSize: { base: "64px", _upright: "48px" },
    marginBlockStart: { base: "5", _upright: "2" },
    fontSize: { base: "[64px]", _upright: "[48px]" },
    fontStretch: "62%",
    fontWeight: "900",
    lineHeight: "1",
  }),
  delta: css.raw({ fontSize: "[0.6em]" }),
  // What to do next stands on ink, as it does at the foot of every front.
  keys: css.raw({
    position: { base: "absolute", _upright: "static" },
    insetInline: "0",
    insetBlockEnd: "0",
    display: "flex",
    flexWrap: { base: "nowrap", _upright: "wrap" },
    justifyContent: "center",
    gap: "3",
    paddingBlockStart: "3.5",
    paddingBlockEnd: "[calc(14px + env(safe-area-inset-bottom, 0px))]",
    paddingInline: "4",
    backgroundColor: "ink.900",
    color: "text",
  }),
  key: css.raw({
    flexGrow: { base: "0", _upright: "1" },
    flexBasis: { base: "auto", _upright: "0" },
    minInlineSize: { base: "220px", _upright: "0" },
    minBlockSize: "52px",
  }),
  // On a phone, a row of its own over the other two.
  home: css.raw({ flexBasis: { base: "auto", _upright: "100%" } }),
};
