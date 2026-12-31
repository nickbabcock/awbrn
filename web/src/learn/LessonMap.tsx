import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { CoFace } from "#/components/CoFace.tsx";
import { MatchFrame, useMatchMode } from "#/matches/components/MatchFrame.tsx";
import { GoKey } from "#/matches/components/MatchKeys.tsx";
import { BackKey } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/links.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { css } from "#styled/css";
import { ENEMY, Speaker, Speech, standingWords, useAnnounceLines } from "./Guide.tsx";
import { linesOf, momentOf, type At, type LessonFile, type Standing } from "./lesson.ts";
import { LESSONS, nextLesson, REGIONS } from "./lessons.ts";
import picture from "./map.png?url";

const TILE = 16;
const COLUMNS = 42;
const ROWS = 30;
const REGION: At = [14, 10];
/** What the map leaves the two sides on a desktop. */
const SIDES = 416;

const WAVE_MS = 900;
const LAST_WAVE_MS = 1600;

/** A lesson just won, on the map its ground is taken on. */
export interface Victory {
  lesson: LessonFile;
  standing: Standing;
}

/** The nine lessons as nine regions of one map: red once won, blue until then. */
export function LessonMap({
  onStart,
  taken,
  won,
}: {
  onStart: (lesson: LessonFile) => void;
  taken: readonly string[];
  /** The lesson the player comes from, if they won it. */
  won: Victory | null;
}) {
  // Until they choose another region.
  const [victory, setVictory] = useState(won);
  const mode = useMatchMode();
  const surfaceRef = useRef<HTMLElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const isSignedIn = useAppSession() !== null;
  const scale = useMapScale();
  const [selected, setSelected] = useState(() => nextLesson(victory?.lesson.id, taken));
  // The next commander steps in once the ground is taken.
  const [isSettled, setIsSettled] = useState(false);
  const isLast = victory?.lesson.id === "match";
  useEffect(() => {
    if (!victory) return;
    const settle = () => setIsSettled(true);
    const timer = window.setTimeout(settle, (isLast ? LAST_WAVE_MS : WAVE_MS) + 300);
    window.addEventListener("pointerdown", settle, { once: true });
    window.addEventListener("keydown", settle, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", settle);
      window.removeEventListener("keydown", settle);
    };
  }, [isLast, victory]);

  // The board that had the focus is gone.
  useEffect(() => {
    if (won) mapRef.current?.focus();
  }, [won]);

  const words = victory ? standingWords(victory.standing) : null;
  const handOver = victory && !isLast && isSettled ? linesOf(victory.lesson, "next") : [];
  useAnnounceLines(handOver);
  const speaker = victory && (isLast || !isSettled) ? victory.lesson.speaker : selected.speaker;
  const isPhone = mode === "phone";
  const main = isPhone ? undefined : speaker;
  const again = (label: string) => (
    <Button
      label={label}
      onClick={() => onStart(victory!.lesson)}
      variant="secondary"
      css={css.raw(quietKey.outline, styles.key)}
    />
  );

  // Once Olaf is beaten, he holds nothing, and whoever taught a lesson has a last word.
  const isBeaten = taken.includes("match");
  const farewell = isBeaten
    ? momentOf(LESSONS.at(-1)!, "farewell")
        ?.say.flat()
        .find(({ who }) => who === selected.speaker)
    : undefined;
  const said = victory ? (
    <Speech lines={[...words!.near, ...handOver]} main={main} />
  ) : (
    <>
      <Speech lines={[farewell ?? { who: selected.speaker, text: selected.brief }]} main={main} />
      <h2 className={css(styles.title)}>{selected.title}</h2>
    </>
  );
  const keys = isLast ? (
    <>
      <RouterButton
        label="Find a player"
        to="/matches"
        variant="secondary"
        css={css.raw(quietKey.outline, styles.key)}
      />
      {isSignedIn ? null : (
        <span className={css(styles.note)}>To play against people, you need an account.</span>
      )}
      {isPhone ? again("Rematch") : null}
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
      {again("Play it again")}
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
          foot={isLast && !isPhone ? again("Rematch") : null}
          head={<span className={css(styles.bar)} />}
          stand={<CoArt coKey={ENEMY} facing="left" />}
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
          stand={<Speaker step={0} who={speaker} />}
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
            className={css(styles.map)}
            style={{ "--map-w": `${COLUMNS * TILE * scale}px` }}
          >
            {LESSONS.map((lesson) => {
              const [column, row] = placeOf(lesson.id);
              const isTaken = taken.includes(lesson.id);
              const isWave = victory?.lesson.id === lesson.id && !isSettled;
              return (
                <span
                  data-army={
                    (isTaken || isBeaten) && !isWave && !(isLast && !isSettled) ? "os" : "bm"
                  }
                  key={lesson.id}
                  className={css(styles.ground)}
                  style={{ gridArea: `${row + 1} / ${column + 1}` }}
                >
                  {isWave && !isLast ? (
                    <Wave from={lastTile(victory.standing)} ms={WAVE_MS} size={REGION} />
                  ) : null}
                </span>
              );
            })}
            {isLast && !isSettled ? (
              <Wave
                from={[2 * REGION[0] + 12, 2 * REGION[1] + 1]}
                ms={LAST_WAVE_MS}
                size={[COLUMNS, ROWS]}
              />
            ) : null}
            <img alt="" draggable={false} src={picture} className={css(styles.picture)} />
            {LESSONS.map((lesson) => {
              const [column, row] = placeOf(lesson.id);
              const isTaken = taken.includes(lesson.id);
              const isSelected = lesson === selected && !isLast && (!victory || isSettled);
              return (
                <button
                  aria-label={`${lesson.region}, ${lesson.title}${isTaken ? ", taken" : ""}`}
                  aria-pressed={isSelected}
                  key={lesson.id}
                  onClick={() => {
                    setSelected(lesson);
                    setVictory(null);
                  }}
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
                  {isTaken && !(lesson.id === victory?.lesson.id && !isSettled) ? (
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

/** The army's color taking ground a tile at a time, outward from `from`. */
function Wave({ from, ms, size: [width, height] }: { from: At; ms: number; size: At }) {
  const farthest = Math.max(from[0], width - 1 - from[0]) + Math.max(from[1], height - 1 - from[1]);
  return (
    <span
      data-army="os"
      className={css(styles.wave)}
      style={{ gridTemplateColumns: `repeat(${width}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: width * height }, (_, at) => {
        const away = Math.abs((at % width) - from[0]) + Math.abs(Math.floor(at / width) - from[1]);
        const style: CSSProperties = { animationDelay: `${Math.round((away / farthest) * ms)}ms` };
        return <span key={at} className={css(styles.waveTile)} style={style} />;
      })}
    </span>
  );
}

function placeOf(id: string): At {
  const row = REGIONS.findIndex((ids) => ids.some((each) => each === id));
  return [REGIONS[row]!.findIndex((each) => each === id), row];
}

/** Where the last thing the player saw happened. */
function lastTile({ happened }: Standing): At {
  const at = happened.findLast((event) => typeof event.at === "string")?.at;
  const [x, y] = String(at ?? "7,5")
    .split(",")
    .map(Number);
  return [x!, y!];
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
    alignItems: { base: "center", _upright: "start" },
    inlineSize: "100%",
    blockSize: "100%",
    minBlockSize: "0",
    overflow: "hidden",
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
  ground: css.raw({ position: "relative", backgroundColor: "army.accent" }),
  wave: css.raw({ ...fill, display: "grid" }),
  waveTile: css.raw({
    backgroundColor: "army.accent",
    animationName: { base: "appear", _reducedMotion: "none" },
    animationDuration: "1ms",
    animationFillMode: "backwards",
  }),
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
