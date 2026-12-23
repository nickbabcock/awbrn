import { useAnnounce, useMediaQuery } from "@astryxdesign/core/hooks";
import { Stack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { getCoFullArt, standingHeight } from "#/components/co_full_art.ts";
import { useGameStore } from "#/engine/store.ts";
import { readyPowers } from "#/matches/components/Armies.tsx";
import {
  freshMoment,
  momentWords,
  type MomentNames,
  type MomentWords,
} from "#/matches/components/board_moment.ts";
import { Ground } from "#/matches/components/Ground.tsx";
import {
  advanceAndHold,
  FRONT_LAG,
  frontTile,
  type FrontArea,
  type FrontSide,
} from "#/matches/components/moving_front.ts";
import { fitHeadline } from "#/play/front_shape.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { BoardMoment } from "#/wasm/awbrn_wasm.js";

/** How many tiles deep a turn's front is, so the map is never hidden. */
const TURN_DEPTH = 5;
/** And of the still one, whose steps hang back from its point. */
const EDGE_DEPTH = FRONT_LAG + 3;
/** Words stand longer than the front that brings them; they hold nothing up. */
const WORDS_LAST = 1.6;

/**
 * The two moments that cross the whole screen: a turn passing, as a front of
 * the new army's ground from its own side to the other, and a CO power, as the
 * commander's ground pushed out over the board and drawn back. A new day is
 * written on ground of its own at the board's corner. With less motion the
 * words stand there, still.
 *
 * Any press ends a moment, and goes on to what it was for. Mount it over the
 * box it crosses; `wordsStyle` places the words over the board.
 */
export function MatchMoment({
  names,
  nameOf,
  nearSeat,
  wordsStyle,
  yourSeat = null,
}: {
  /** Whose turn is named as it begins, where the page does not say it large. */
  names: MomentNames;
  /** What the page calls a seat. */
  nameOf?: (playerId: number) => string | null;
  /** The seat on the near side, whose ground comes from there. */
  nearSeat: number | null;
  wordsStyle?: stylex.StyleXStyles;
  /** The viewer's own seat. */
  yourSeat?: number | null;
}) {
  const moment = useGameStore((state) => state.moment);
  const roster = useGameStore((state) => state.playerRoster);
  const isStill = useMediaQuery("(prefers-reduced-motion: reduce)");
  const announce = useAnnounce({ hasReplace: true });
  // A moment marked before this board was put up is not news: it belongs to
  // the board that was here, or was already seen.
  const [seenBefore] = useState(() => useGameStore.getState().momentCount);
  const [shown, setShown] = useState<{ count: number; area: FrontArea } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const fresh = freshMoment(moment, seenBefore);
  const words = moment === null ? null : momentWords(moment, roster, { nameOf, names, yourSeat });
  const latest = useRef(words);
  latest.current = words;

  // A new moment is shown from the start, over any still showing, and said
  // once.
  useEffect(() => {
    if (fresh === null || box.current === null) return;
    setShown({
      count: fresh,
      area: {
        width: box.current.clientWidth,
        height: box.current.clientHeight,
        tile: frontTile(useGameStore.getState().boardView?.scale ?? null),
      },
    });
    const said = latest.current?.announcement ?? null;
    if (said !== null) announce(said);
  }, [announce, fresh]);

  const lastsMs = (moment?.lastsMs ?? 0) * (isStill ? 1 : WORDS_LAST);
  const isShown = shown !== null && shown.count === fresh;
  useEffect(() => {
    if (!isShown) return;
    const putAway = () => setShown(null);
    const timer = window.setTimeout(putAway, lastsMs);
    window.addEventListener("keydown", putAway, { capture: true });
    window.addEventListener("pointerdown", putAway, { capture: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", putAway, { capture: true });
      window.removeEventListener("pointerdown", putAway, { capture: true });
    };
  }, [fresh, isShown, lastsMs]);

  // A phone shows no full picture until a power goes up, so the picture of a
  // commander about to use one is fetched ahead.
  const active = roster?.players.find((player) => player.playerId === roster.activePlayerId);
  const nextArt =
    active && readyPowers(active).length > 0 ? (getCoFullArt(active.coKey)?.url ?? null) : null;
  useEffect(() => {
    if (nextArt !== null) new Image().src = nextArt;
  }, [nextArt]);

  const side: FrontSide = moment?.playerId === nearSeat ? "near" : "far";
  return (
    <>
      <Stack aria-hidden="true" ref={box} xstyle={styles.box}>
        {isShown && moment !== null && words !== null && !isStill ? (
          <Crossing area={shown.area} key={shown.count} moment={moment} side={side} words={words} />
        ) : null}
      </Stack>
      {isShown && moment?.kind === "turn" && words !== null && isStill && names === "none" ? (
        <Edge
          area={shown.area}
          factionCode={words.factionCode}
          key={`edge-${shown.count}`}
          lastsMs={lastsMs}
          side={side}
          wordsStyle={wordsStyle}
        />
      ) : isShown && moment !== null && words !== null && (isStill || moment.kind === "turn") ? (
        <Words
          area={shown.area}
          isStill={isStill}
          key={`words-${shown.count}`}
          lastsMs={lastsMs}
          side={side}
          words={words}
          wordsStyle={wordsStyle}
        />
      ) : null}
    </>
  );
}

function Crossing({
  area,
  moment,
  side,
  words,
}: {
  area: FrontArea;
  moment: BoardMoment;
  side: FrontSide;
  words: MomentWords;
}) {
  const [isOver, setIsOver] = useState(false);
  const { lastsMs } = moment;
  useEffect(() => {
    const timer = window.setTimeout(() => setIsOver(true), lastsMs);
    return () => window.clearTimeout(timer);
  }, [lastsMs]);
  if (isOver) return null;
  const columns = Math.ceil(area.width / area.tile);
  if (moment.kind === "turn") {
    return (
      <Ground
        factionCode={words.factionCode}
        motion={{
          area,
          depth: TURN_DEPTH,
          lastsMs,
          side,
          stops: [
            { at: 0, front: 0 },
            { at: 0.78, front: columns + FRONT_LAG + TURN_DEPTH },
            { at: 1, front: columns + FRONT_LAG + TURN_DEPTH },
          ],
        }}
      />
    );
  }
  // Half of a wide screen, and nearly all of a phone: the commander needs it.
  const isTall = area.width < area.height;
  const room = area.width * (isTall ? 1 : 0.5);
  const lines = words.title?.split(" ") ?? [];
  const longest = lines.reduce((most, line) => (line.length > most.length ? line : most), "");
  const size = fitHeadline(longest, room - 40, isTall ? 72 : 112);
  return (
    <Ground
      factionCode={words.factionCode}
      motion={{
        area,
        lastsMs,
        side,
        stops: advanceAndHold(Math.ceil(room / area.tile) + FRONT_LAG + 2),
      }}
    >
      <Stack xstyle={[styles.stand, styles.room(room), side === "far" && styles.standFar]}>
        <CoArt
          coKey={words.coKey}
          facing={side === "near" ? "right" : "left"}
          x={isTall ? "50%" : "46%"}
          // On the foot of the screen, or cut by it to leave the name clear.
          y={Math.round(
            Math.max(
              area.height * 0.08 + lines.length * size,
              area.height - standingHeight(words.coKey),
            ),
          )}
        />
        <VStack
          gap={0}
          xstyle={[styles.power, side === "far" && styles.powerFar, styles.size(size)]}
        >
          {lines.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
        </VStack>
      </Stack>
    </Ground>
  );
}

/** A turn passing with less motion: the new army's ground stands at its side of the board. */
function Edge({
  area,
  factionCode,
  lastsMs,
  side,
  wordsStyle,
}: {
  area: FrontArea;
  factionCode: string | null;
  lastsMs: number;
  side: FrontSide;
  wordsStyle?: stylex.StyleXStyles;
}) {
  const own = { ...area, width: EDGE_DEPTH * area.tile };
  return (
    <Stack
      aria-hidden="true"
      xstyle={[
        styles.words,
        styles.edge,
        side === "far" && styles.wordsFar,
        styles.edgeWidth(own.width),
        wordsStyle,
      ]}
    >
      <Ground
        factionCode={factionCode}
        motion={{
          area: own,
          lastsMs,
          side,
          stops: [
            { at: 0, front: EDGE_DEPTH },
            { at: 1, front: EDGE_DEPTH },
          ],
        }}
      />
    </Stack>
  );
}

/** Words on ground pushed out over the board's corner from the army's side. */
function Words({
  area,
  isStill,
  lastsMs,
  side,
  words,
  wordsStyle,
}: {
  area: FrontArea;
  isStill: boolean;
  lastsMs: number;
  side: FrontSide;
  words: MomentWords;
  wordsStyle?: stylex.StyleXStyles;
}) {
  const { coKey, day, title } = words;
  if (title === null && day === null) return null;
  // Enough for the face, where a power's commander is shown.
  const rows = coKey === null ? 2 : Math.ceil(132 / area.tile);
  // Room for a face and a power's name, or for a day alone.
  const tiles = Math.min(
    Math.ceil((coKey !== null ? 560 : title === null ? 260 : 400) / area.tile),
    Math.floor(area.width / area.tile),
  );
  const own = { width: tiles * area.tile, height: rows * area.tile, tile: area.tile };
  const stops = advanceAndHold(tiles + 2);
  // A power's name wants the whole strip: no steps cut into it.
  const stillFront = tiles + (coKey === null ? 1 : FRONT_LAG + 2);
  return (
    <Stack
      aria-hidden="true"
      xstyle={[
        styles.words,
        side === "far" && styles.wordsFar,
        styles.wordsBox(own.width, own.height),
        wordsStyle,
      ]}
    >
      <Ground
        factionCode={words.factionCode}
        motion={{
          area: own,
          lagFrom: 1,
          lastsMs,
          side,
          stops: isStill
            ? [
                { at: 0, front: stillFront },
                { at: 1, front: stillFront },
              ]
            : stops,
        }}
      >
        {coKey === null ? null : (
          <Stack xstyle={[styles.face, side === "far" && styles.faceFar]}>
            <CoArt coKey={coKey} facing={side === "near" ? "right" : "left"} x="50%" y={6} />
          </Stack>
        )}
        <VStack
          gap={0}
          xstyle={[
            styles.lines,
            side === "far" && styles.linesFar,
            coKey !== null && (side === "near" ? styles.besideFace : styles.besideFaceFar),
          ]}
        >
          {title === null ? null : (
            <span
              {...stylex.props(
                styles.line,
                styles.size(fitHeadline(title, own.width - (coKey === null ? 90 : 190), 36)),
              )}
            >
              {title}
            </span>
          )}
          {day === null ? null : (
            <span {...stylex.props(title === null ? styles.dayAlone : styles.day)}>{day}</span>
          )}
        </VStack>
      </Ground>
    </Stack>
  );
}

const styles = stylex.create({
  // Over the armies and the board's own keys. Presses go through it.
  box: {
    position: "absolute",
    inset: 0,
    zIndex: 5,
    overflow: "hidden",
    pointerEvents: "none",
  },
  stand: {
    position: "absolute",
    insetBlock: 0,
    left: 0,
  },
  standFar: {
    left: "auto",
    right: 0,
  },
  room: (width: number) => ({
    inlineSize: `${width}px`,
  }),
  power: {
    position: "absolute",
    insetBlockStart: "8%",
    insetInline: "20px",
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.03em",
    lineHeight: 0.9,
    whiteSpace: "nowrap",
  },
  powerFar: {
    alignItems: "flex-end",
  },
  size: (size: number) => ({
    fontSize: `${size}px`,
  }),
  words: {
    position: "relative",
    zIndex: 6,
    alignSelf: "start",
    justifySelf: "start",
    maxInlineSize: "100%",
    pointerEvents: "none",
  },
  edge: {
    alignSelf: "stretch",
    overflow: "hidden",
  },
  edgeWidth: (width: number) => ({
    inlineSize: `${width}px`,
  }),
  wordsFar: {
    justifySelf: "end",
  },
  wordsBox: (width: number, height: number) => ({
    inlineSize: `${width}px`,
    blockSize: `${height}px`,
  }),
  face: {
    position: "absolute",
    insetBlock: 0,
    left: 0,
    inlineSize: "150px",
    overflow: "hidden",
  },
  faceFar: {
    left: "auto",
    right: 0,
  },
  lines: {
    position: "absolute",
    inset: 0,
    justifyContent: "center",
    paddingInline: "16px",
  },
  linesFar: {
    alignItems: "flex-end",
  },
  besideFace: {
    paddingInlineStart: "158px",
  },
  besideFaceFar: {
    paddingInlineEnd: "158px",
  },
  line: {
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.03em",
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
  day: {
    marginBlockStart: "3px",
    fontSize: "24px",
    fontStretch: "62%",
    fontWeight: 900,
    lineHeight: 1,
  },
  dayAlone: {
    fontSize: { default: "48px", [pageLayout.uprightPhoneMedia]: "40px" },
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.02em",
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
});
