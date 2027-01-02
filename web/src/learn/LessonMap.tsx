import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { getCoFullArt } from "#/components/co_full_art.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { MatchFrame, useMatchMode } from "#/matches/components/MatchFrame.tsx";
import { GoKey } from "#/matches/components/MatchKeys.tsx";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/links.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { css } from "#styled/css";
import { Speaker, Speech, standingWords } from "./Guide.tsx";
import { ENEMY, lastTile, momentOf, type At, type LessonFile, type Standing } from "./lesson.ts";
import { LESSONS, nextLesson, REGIONS } from "./lessons.ts";
import picture from "./map.png?url";
import { Wave } from "./Wave.tsx";

const TILE = 16;
const COLUMNS = 42;
const ROWS = 30;
const REGION: At = [14, 10];
/** What the map leaves the two sides on a desktop. */
const SIDES = 416;

/** A lesson just won, on the map its ground is taken on. */
export interface Victory {
  lesson: LessonFile;
  standing: Standing;
}

/** The nine lessons as nine regions of one map: red once won, blue until then. */
export function LessonMap({
  isBack,
  onStart,
  taken,
  won,
}: {
  /** The player comes from a lesson. */
  isBack: boolean;
  onStart: (lesson: LessonFile) => void;
  taken: readonly string[];
  /** The lesson the player comes from, if they won it. */
  won: Victory | null;
}) {
  // What is shown follows from the region they choose, or until then from what they have won.
  const [chosen, setChosen] = useState<LessonFile | null>(null);
  const mode = useMatchMode();
  const surfaceRef = useRef<HTMLElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const isSignedIn = useAppSession() !== null;
  const scale = useMapScale();

  const last = LESSONS.at(-1)!;
  // Once Olaf is beaten, he holds nothing.
  const isBeaten = taken.includes(last.id);
  const isFinished = isBeaten && chosen === null;
  const victory = chosen === null ? won : null;
  const isLast = victory?.lesson === last;
  const selected = chosen ?? (isBeaten ? (won?.lesson ?? last) : nextLesson(won?.lesson.id, taken));
  const { speaker } = victory?.lesson ?? selected;

  // The board that had the focus is gone.
  useEffect(() => {
    if (isBack) mapRef.current?.focus();
  }, [isBack]);
  // Their picture is there when the next lesson opens.
  useEffect(() => {
    new Image().src = getCoFullArt(selected.speaker)?.url ?? "";
  }, [selected]);

  const isPhone = mode === "phone";
  const words = victory && standingWords(victory.standing);
  const outline = css.raw(quietKey.outline, styles.key);
  const again = isFinished ? (
    <Button
      label={selected === last ? "Rematch" : "Play it again"}
      onClick={() => onStart(selected)}
      variant="secondary"
      css={outline}
    />
  ) : null;

  // Whoever taught a lesson has a last word once Olaf is beaten.
  const farewell = isBeaten
    ? momentOf(last, "farewell")
        ?.say.flat()
        .find(({ who }) => who === speaker)
    : undefined;
  const said = words ? (
    <Speech lines={words.near} main={speaker} />
  ) : isFinished ? null : (
    <>
      <Speech lines={[farewell ?? { who: speaker, text: selected.brief }]} main={speaker} />
      <h2 className={css(styles.title)}>{selected.title}</h2>
    </>
  );
  const keys = isFinished ? (
    <>
      <RouterButton label="Find a player" to="/matches" variant="secondary" css={outline} />
      {isSignedIn ? null : (
        <span className={css(styles.note)}>To play against people, you need an account.</span>
      )}
      {isPhone ? again : null}
      <RouterButton
        label="Play a match"
        search={{ cpu: "ai-easy-v2" }}
        size="lg"
        to="/matches/new"
        variant="primary"
      />
    </>
  ) : victory ? (
    <>
      <Button
        label="Play it again"
        onClick={() => onStart(victory.lesson)}
        variant="secondary"
        css={outline}
      />
      <GoKey label="Next lesson" onPress={() => onStart(selected)} />
    </>
  ) : (
    <GoKey label="Start" onPress={() => onStart(selected)} />
  );
  const bar = (
    <span className={css(styles.bar)}>
      <BackKey label="Back to the site" to="/" />
      <b className={css(styles.barTitle)}>Learn to play</b>
    </span>
  );

  return (
    <MatchFrame
      boardWidth={COLUMNS * TILE * scale}
      dock={
        isPhone ? (
          <div data-army="os" className={css(styles.under)}>
            <div className={css(styles.underWords)}>
              {said}
              <Speech lines={words?.far ?? []} />
            </div>
            {keys}
          </div>
        ) : (
          <div className={css(styles.corner)}>{keys}</div>
        )
      }
      far={
        <Side
          army="bm"
          foot={isPhone ? null : again}
          head={<span className={css(styles.bar)} />}
          stand={<Speaker isOut={isBeaten} spoken={0} who={ENEMY} />}
        >
          <Speech lines={words?.far ?? []} main={ENEMY} />
        </Side>
      }
      fullscreenMode="off"
      heading="Learn to play"
      label="Lessons"
      mode={mode}
      moment={null}
      near={
        <Side
          army="os"
          foot={mode === "side" ? null : keys}
          head={bar}
          stand={<Speaker spoken={0} who={speaker} />}
        >
          {said}
        </Side>
      }
      scoreline={
        <div data-army="os" className={css(styles.top)}>
          {bar}
        </div>
      }
      surfaceRef={surfaceRef}
      table={
        <div className={css(styles.table)}>
          <div
            ref={mapRef}
            tabIndex={-1}
            className={css(styles.map, won !== null && styles.arriving)}
            style={{ "--map-w": `${COLUMNS * TILE * scale}px` }}
          >
            {LESSONS.map((lesson) => {
              const [column, row] = placeOf(lesson.id);
              const isTaken = taken.includes(lesson.id);
              return (
                <span
                  data-army={isTaken || (isBeaten && !isLast) ? "os" : "bm"}
                  key={lesson.id}
                  className={css(styles.ground)}
                  style={{ gridArea: `${row + 1} / ${column + 1}` }}
                />
              );
            })}
            {/* The last ground taken takes all of it, from there out. */}
            {isLast ? <Wave from={lastOnMap(victory!)} ms={1600} size={[COLUMNS, ROWS]} /> : null}
            <img alt="" draggable={false} src={picture} className={css(styles.picture)} />
            {LESSONS.map((lesson) => {
              const [column, row] = placeOf(lesson.id);
              const isTaken = taken.includes(lesson.id);
              const isSelected = lesson === selected && !isFinished;
              return (
                <button
                  aria-label={`${lesson.region}, ${lesson.title}${isTaken ? ", taken" : ""}`}
                  aria-pressed={isSelected}
                  key={lesson.id}
                  onClick={() => setChosen(lesson)}
                  type="button"
                  className={css(styles.region, isSelected && styles.regionOn)}
                  style={{ gridArea: `${row + 1} / ${column + 1}` }}
                >
                  {isSelected ? (
                    <span className={css(styles.crop)}>
                      <img
                        alt=""
                        draggable={false}
                        src={picture}
                        className={css(styles.cropped)}
                        style={{ left: `${column * -100}%`, top: `${row * -100 - 10}%` }}
                      />
                    </span>
                  ) : null}
                  <b className={css(styles.name)}>{lesson.region}</b>
                  {isTaken ? (
                    <span className={css(styles.holder)}>
                      <CoFace
                        coKey={lesson.speaker}
                        factionCode="os"
                        size={mode === "desk" ? "md" : "sm"}
                      />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          {isPhone ? (
            <div data-army="os" className={css(styles.standing)}>
              <Speaker spoken={0} who={speaker} />
            </div>
          ) : null}
        </div>
      }
    />
  );
}

/** One side of the map, laid out as an army's side of a match. */
function Side({
  army,
  children,
  foot,
  head,
  stand,
}: {
  army: string;
  children: ReactNode;
  foot: ReactNode;
  head: ReactNode;
  stand: ReactNode;
}) {
  return (
    <div data-army={army} className={css(styles.side)}>
      <div className={css(styles.head)}>
        {head}
        <div className={css(styles.stand)}>{stand}</div>
      </div>
      <div className={css(styles.words)}>{children}</div>
      {foot ? <div className={css(styles.foot)}>{foot}</div> : null}
    </div>
  );
}

function placeOf(id: string): At {
  const row = REGIONS.findIndex((ids) => ids.some((each) => each === id));
  return [REGIONS[row]!.findIndex((each) => each === id), row];
}

/** Where on the whole map a match was won. */
function lastOnMap({ lesson, standing }: Victory): At {
  const [column, row] = placeOf(lesson.id);
  const [x, y] = lastTile(standing);
  return [column * REGION[0] + x, row * REGION[1] + y];
}

/** How many times its size the map stands at, in half steps: the art is not resampled at a whole one. */
function useMapScale(): number {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const read = () => {
      const { innerHeight, innerWidth } = window;
      const fits = Math.min(innerHeight / (ROWS * TILE), (innerWidth - SIDES) / (COLUMNS * TILE));
      setScale(Math.max(0.5, Math.floor(fits * 2) / 2));
    };
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, []);
  return scale;
}

const fill = { position: "absolute", inset: "0" } as const;

const styles = {
  side: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "3",
    minInlineSize: "0",
    blockSize: "100%",
    paddingBlockEnd: { base: "3.5", _flankWide: "6", _flankSide: "2.5" },
    backgroundColor: "army.wash",
    color: "army.text",
  }),
  head: css.raw({ flexShrink: "0", backgroundColor: "army.accent", color: "army.on" }),
  bar: css.raw({
    display: "flex",
    alignItems: "center",
    minBlockSize: { base: "48px", _flankWide: "56px", _flankSide: "44px" },
    paddingInline: { base: "1.5", _flankWide: "3.5", _flankSide: "0.5" },
  }),
  barTitle: css.raw({
    paddingInlineStart: "1",
    fontSize: { base: "18", _flankWide: "22", _flankSide: "14" },
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.02em",
    lineHeight: "1.1",
  }),
  stand: css.raw({
    position: "relative",
    display: { base: "block", _flankSide: "none" },
    overflow: "hidden",
    blockSize: { base: "42cqh", _flankShort: "220px", _flankShorter: "150px" },
    backgroundColor: "army.dark",
  }),
  words: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    gap: "3",
    minBlockSize: "0",
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
    fontSize: {
      base: "18",
      _flankWide: "[24px]",
      _flankShort: "16",
      _flankShorter: "15",
      _flankSide: "13",
    },
    overflowY: "auto",
  }),
  title: css.raw({ color: "text" }),
  note: css.raw({ margin: "0", textStyle: "label" }),
  foot: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    gap: "2.5",
    paddingInline: { base: "3.5", _flankWide: "7", _flankSide: "2.5" },
  }),
  corner: css.raw({ display: "grid", gap: "2", padding: "2" }),
  key: css.raw({ inlineSize: "100%", flexShrink: "0" }),
  top: css.raw({ backgroundColor: "army.accent", color: "army.on" }),
  // Under the map on a phone: what is said, and the keys.
  under: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "2.5",
    maxBlockSize: "[calc(100dvh - 48px - 74vw)]",
    paddingBlockStart: "3",
    paddingBlockEnd: "[calc(12px + env(safe-area-inset-bottom, 0px))]",
    paddingInline: "3",
    backgroundColor: "army.wash",
    color: "army.text",
  }),
  underWords: css.raw({
    fontSize: "16",
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    gap: "3",
    minBlockSize: "0",
    overflowY: "auto",
  }),
  table: css.raw({
    display: "grid",
    justifyItems: "center",
    // Held at the top on a phone, whatever is said under it.
    alignItems: { base: "center", _upright: "stretch" },
    gridTemplateRows: { _upright: "auto minmax(0, 1fr)" },
    inlineSize: "100%",
    blockSize: "100%",
    minBlockSize: "0",
    overflow: "hidden",
  }),
  // Whoever talks, in what is left between the map and their words.
  standing: css.raw({
    position: "relative",
    overflow: "hidden",
    inlineSize: "100%",
    minBlockSize: "0",
    backgroundColor: "army.dark",
  }),
  map: css.raw({
    position: "relative",
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gridTemplateRows: "repeat(3, minmax(0, 1fr))",
    inlineSize: { base: "min(100%, var(--map-w))", _upright: "100%" },
    aspectRatio: "42 / 30",
    isolation: "isolate",
    outlineStyle: "none",
  }),
  // Out of the won board, which stood there in the same color.
  arriving: css.raw({
    animationName: { base: "appear", _reducedMotion: "none" },
    animationDuration: "320ms",
  }),
  ground: css.raw({ position: "relative", backgroundColor: "army.accent" }),
  // One row of the picture stands over the map's top, for what is tall there.
  picture: css.raw({
    position: "absolute",
    insetBlockStart: "[calc(-100% / 30)]",
    insetInlineStart: "0",
    inlineSize: "100%",
    maxInlineSize: "none",
    filter: "grayscale(1)",
    imageRendering: { base: "pixelated", _upright: "auto" },
    mixBlendMode: "multiply",
    pointerEvents: "none",
  }),
  region: css.raw({
    position: "relative",
    display: "grid",
    placeItems: "center",
    minInlineSize: "0",
    padding: "0",
    borderStyle: "none",
    backgroundColor: { base: "transparent", _hover: "tint.pressed" },
    boxShadow: "inset 0 0 0 1px {colors.ink.900}",
    outlineOffset: "-8px",
  }),
  regionOn: css.raw({
    zIndex: "1",
    boxShadow: "0 0 0 4px {colors.white}, 0 0 0 6px {colors.ink.900}",
  }),
  crop: css.raw({ ...fill, overflow: "hidden" }),
  cropped: css.raw({
    position: "absolute",
    inlineSize: "300%",
    maxInlineSize: "none",
    imageRendering: { base: "pixelated", _upright: "auto" },
  }),
  name: css.raw({
    position: "relative",
    color: "text",
    fontSize: { base: "[clamp(15px, 1.6vw, 34px)]", _upright: "17" },
    fontWeight: "900",
    lineHeight: "1",
    textAlign: "center",
    WebkitTextStroke: "5px {colors.ink.900}",
    paintOrder: "stroke fill",
  }),
  holder: css.raw({ position: "absolute", insetBlockEnd: "0", insetInlineStart: "0" }),
};
