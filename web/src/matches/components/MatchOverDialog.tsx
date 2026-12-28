import { Dialog } from "@astryxdesign/core/Dialog";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useId, useState } from "react";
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
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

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
  const titleId = useId();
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
    <Stack xstyle={styles.stage}>
      <VStack
        gap={0}
        xstyle={[
          styles.say,
          winner !== null && side === "far" && styles.sayFar,
          !isDuel && styles.sayAll,
          winner === null && styles.sayAlone,
        ]}
      >
        <h2
          data-autofocus
          id={titleId}
          tabIndex={-1}
          {...stylex.props(styles.title, styles.titleSize(wideLetters * 0.74, letters * 0.74))}
        >
          {title}
        </h2>
        {isOwnLoss ? (
          <p {...stylex.props(styles.reason)}>{reasonLabel(viewerSeat)}</p>
        ) : (
          <ul {...stylex.props(styles.seats)}>
            {told.map((seat) => {
              const army = armyOf(seat.slotIndex);
              const team = teamFromId(seat.teamId);
              return (
                <li key={seat.slotIndex} {...stylex.props(styles.seat)}>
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
          <HStack
            aria-busy={ratingChange ? undefined : true}
            aria-label="Rating"
            as="span"
            role="group"
            xstyle={[figureStyles.figure, styles.rating]}
          >
            {ratingChange ? (
              <>
                <b>{Math.round(ratingChange.ratingAfter)}</b>
                <span {...stylex.props(styles.delta)}>
                  {formatDelta(ratingChange.ratingAfter - ratingChange.ratingBefore)}
                </span>
              </>
            ) : null}
          </HStack>
        ) : null}
      </VStack>
      {winner ? (
        <Stack
          aria-hidden="true"
          xstyle={[
            styles.stand,
            styles.standing(HEAD_ROOM + standingHeight(winner.entry.coKey)),
            side === "far" && styles.standFar,
          ]}
        >
          <CoArt
            coKey={winner.entry.coKey}
            facing={side === "near" ? "right" : "left"}
            x="50%"
            y={HEAD_ROOM}
          />
        </Stack>
      ) : null}
      <footer {...stylex.props(styles.keys)}>
        <RouterButton label="Home" to="/" variant="primary" xstyle={[styles.key, styles.home]} />
        <Button
          label="Watch replay"
          onClick={onWatchReplay}
          variant="secondary"
          xstyle={styles.key}
        />
        <Button
          label="Final board"
          onClick={() => onOpenChange(false)}
          variant="secondary"
          xstyle={styles.key}
        />
      </footer>
    </Stack>
  );

  return (
    <Dialog
      aria-labelledby={titleId}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      padding={0}
      purpose="info"
      variant="fullscreen"
      xstyle={[overlayMotion.dialog, styles.dialog]}
    >
      {area === null ? null : (
        <Ground
          factionCode={winner?.entry.displayFactionCode ?? null}
          key={isStill ? "still" : "moving"}
          motion={{
            area,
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
    </Dialog>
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

const PHONE = pageLayout.uprightPhoneMedia;
const SIDE = pageLayout.sidewaysMedia;

const styles = stylex.create({
  // The screen is the ground's to cover: until it has, the match shows.
  dialog: {
    overflow: "hidden",
    backgroundColor: "transparent",
    "::backdrop": {
      backgroundColor: "transparent",
    },
  },
  // A phone puts the words over the commander, who gets the room they leave.
  stage: {
    position: "absolute",
    inset: 0,
    display: { default: "block", [PHONE]: "flex" },
    flexDirection: "column",
  },
  stand: {
    position: { default: "absolute", [PHONE]: "relative" },
    left: { default: 0, [PHONE]: "auto" },
    flex: { default: "none", [PHONE]: "1 1 0" },
    inlineSize: { default: "40%", [PHONE]: "100%" },
    minBlockSize: 0,
    overflow: { default: "visible", [PHONE]: "hidden" },
  },
  // On the row of keys, or cut by it where the screen is short.
  standing: (height: number) => ({
    top: { default: `max(64px, calc(100% - 80px - ${height}px))`, [PHONE]: "auto" },
  }),
  standFar: {
    left: { default: "60%", [PHONE]: "auto" },
  },
  say: {
    position: { default: "absolute", [PHONE]: "static" },
    left: "38%",
    right: "4%",
    top: { default: "24%", [SIDE]: "12%" },
    paddingInline: { default: 0, [PHONE]: "18px" },
    paddingBlockStart: { default: 0, [PHONE]: "calc(28px + env(safe-area-inset-top, 0px))" },
    maxBlockSize: { default: "calc(76% - 100px)", [PHONE]: "none", [SIDE]: "calc(88% - 90px)" },
  },
  sayFar: {
    left: "4%",
    right: "38%",
  },
  // A row for every army needs the height.
  sayAll: {
    top: { default: "7%", [SIDE]: "4%" },
    maxBlockSize: { default: "calc(93% - 100px)", [PHONE]: "none", [SIDE]: "calc(96% - 90px)" },
  },
  // After a draw no commander stands beside the words, or holds a phone's keys
  // at its foot.
  sayAlone: {
    left: "4%",
    flexGrow: 1,
  },
  title: {
    margin: 0,
    color: "inherit",
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.03em",
    lineHeight: 0.92,
    outline: "none",
  },
  titleSize: (wide: number, narrow: number) => ({
    fontSize: {
      default: `min(170px, calc(56vw / ${wide}))`,
      [PHONE]: `min(104px, calc((100vw - 36px) / ${narrow}))`,
      [SIDE]: `min(76px, calc(56vw / ${wide}))`,
    },
  }),
  reason: {
    margin: 0,
    color: "inherit",
    marginBlockStart: { default: "18px", [PHONE]: "10px" },
    fontSize: { default: "28px", [PHONE]: "20px" },
    fontWeight: 750,
    lineHeight: 1.1,
  },
  seats: {
    display: "grid",
    justifyContent: "start",
    gap: { default: "4px", [PHONE]: 0 },
    minBlockSize: 0,
    overflowY: "auto",
    margin: 0,
    marginBlockStart: { default: "18px", [PHONE]: "8px" },
    paddingBlock: "4px",
    paddingInline: 0,
    fontSize: { default: "19px", [PHONE]: "16px" },
    listStyle: "none",
  },
  seat: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-3"],
    minBlockSize: "44px",
  },
  // One height whether the figures are in or still on their way.
  rating: {
    display: "flex",
    alignItems: "baseline",
    gap: "12px",
    minBlockSize: { default: "64px", [PHONE]: "48px" },
    marginBlockStart: { default: "20px", [PHONE]: "8px" },
    fontSize: { default: "64px", [PHONE]: "48px" },
    fontStretch: "62%",
    fontWeight: 900,
    lineHeight: 1,
  },
  delta: {
    fontSize: "0.6em",
  },
  // What to do next stands on ink, as it does at the foot of every front.
  keys: {
    position: { default: "absolute", [PHONE]: "static" },
    insetInline: 0,
    insetBlockEnd: 0,
    display: "flex",
    flexWrap: { default: "nowrap", [PHONE]: "wrap" },
    justifyContent: "center",
    gap: "12px",
    paddingBlockStart: "14px",
    paddingBlockEnd: "calc(14px + env(safe-area-inset-bottom, 0px))",
    paddingInline: "16px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  key: {
    flexGrow: { default: 0, [PHONE]: 1 },
    flexBasis: { default: "auto", [PHONE]: 0 },
    minInlineSize: { default: "220px", [PHONE]: 0 },
    minBlockSize: "52px",
  },
  // On a phone, a row of its own over the other two.
  home: {
    flexBasis: { default: "auto", [PHONE]: "100%" },
  },
});
