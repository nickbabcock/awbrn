/*
 * The visitor's home page, for somebody who has never heard of the game: a match to watch,
 * then what the game has beyond it. It shows only what a new account can reach today.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";
import { getCoAbilities } from "#/co_abilities.ts";
import { coRoster } from "#/co_roster.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { duelMaps } from "#/home/home_maps.ts";
import { WatchStage } from "#/home/watch/WatchStage.tsx";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { RouterButton } from "#/ui/links.tsx";
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";

const MAP_COUNT = 6;

/**
 * Five who play apart, each with the army they serve: what their units do every day, and what
 * their super power does. `co_abilities.ts` has both in full.
 */
const COMMANDERS = [
  {
    coKey: "sami",
    code: "os",
    name: "Sami",
    everyDay: "Infantry capture 50% faster.",
    power: "Infantry capture in one turn.",
  },
  {
    coKey: "colin",
    code: "bm",
    name: "Colin",
    everyDay: "Units cost 20% less and hit 10% weaker.",
    power: "The more money saved, the harder units hit.",
  },
  {
    coKey: "eagle",
    code: "ge",
    name: "Eagle",
    everyDay: "Aircraft hit 15% harder, ships 30% weaker.",
    power: "Tanks, ships and aircraft act again.",
  },
  {
    coKey: "kanbei",
    code: "yc",
    name: "Kanbei",
    everyDay: "Units cost 20% more but hit and defend 30% better.",
    power: "Units defend better and strike back 50% harder.",
  },
  {
    coKey: "hawke",
    code: "bh",
    name: "Hawke",
    everyDay: "Units hit 10% harder.",
    power: "His army heals and every enemy unit is hurt.",
  },
] as const;

export function Landing() {
  const { data } = useInfiniteQuery(rankedMapsQueryOptions());
  const maps = useMemo(() => {
    const catalog = data?.pages.flatMap((page) => page.maps) ?? [];
    return [...new Set([...duelMaps(catalog), ...catalog])].slice(0, MAP_COUNT);
  }, [data]);

  const blue = css.raw({ backgroundColor: "army.accent", color: "army.on" });

  return (
    <Stack gap="0">
      <section className={css(styles.hero)}>
        <div className={css(styles.titleBox, blue)} data-army="bm">
          <h1 className={css(styles.title)}>Advance Wars</h1>
        </div>
        <div className={css(styles.panel, blue)} data-army="bm">
          <div className={css(styles.join)}>
            <SignUp />
            <Link to="/learn" className={css(styles.link, styles.learn)}>
              Learn to play
            </Link>
          </div>
          <span aria-hidden="true" className={css(styles.ally)}>
            <CoArt coKey="rachel" facing="right" x="0px" y={0} />
          </span>
        </div>
        <WatchStage />
        <div
          data-army="gs"
          aria-hidden="true"
          className={css(styles.enemy, { backgroundColor: "army.accent", color: "army.on" })}
        >
          <CoArt coKey="andy" facing="left" x="50%" y={24} />
        </div>
      </section>

      <section aria-labelledby="commanders" className={css(styles.section)}>
        <Title id="commanders">Pick one of {coRoster.length} commanders</Title>
        <ul className={css(styles.commanders)}>
          {COMMANDERS.map(({ code, coKey, everyDay, name, power }) => (
            <li
              data-army={code}
              key={coKey}
              className={css(styles.commander, {
                backgroundColor: "army.accent",
                color: "army.on",
              })}
            >
              <span
                data-army={code}
                aria-hidden="true"
                className={css(styles.portrait, { backgroundColor: "army.dark" })}
              >
                <CoArt coKey={coKey} facing="left" x="50%" y={18} />
              </span>
              <div className={css(styles.commanderWords)}>
                <b className={css(styles.commanderName)}>{name}</b>
                {everyDay}
                <div className={css(styles.power)}>
                  <b className={css(styles.powerName)}>{getCoAbilities(coKey)?.superPower.name}</b>
                  {power}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {maps.length > 0 ? (
        <section aria-labelledby="maps" className={css(styles.section)}>
          <div className={css(styles.mapsHead)}>
            <Title id="maps">Maps</Title>
            <Link to="/maps" className={css(styles.link)}>
              All maps
            </Link>
          </div>
          <div className={css(styles.maps)}>
            {maps.map((map) => (
              <MapPlate key={map.mapId} map={map} />
            ))}
          </div>
        </section>
      ) : null}

      <section
        data-army="os"
        aria-labelledby="opponents"
        className={css(styles.closing, { backgroundColor: "army.accent", color: "army.on" })}
      >
        <div className={css(styles.closingWords)}>
          <h2 id="opponents" className={css(styles.closingTitle)}>
            Play the CPU or people
          </h2>
          <p className={css(styles.closingText)}>
            The CPU is Easy, Medium or Hard. Against people, play live or a turn a day.
          </p>
          <SignUp />
        </div>
        <span aria-hidden="true" className={css(styles.closingArt)}>
          <CoArt coKey="max" facing="left" x="0px" y={0} />
        </span>
      </section>

      <p className={css(styles.awbw)}>
        From AWBW?{" "}
        <Link to="/replay" className={css(styles.link)}>
          Open a replay
        </Link>{" "}
        or{" "}
        <Link to="/planner" className={css(styles.link)}>
          plan a turn
        </Link>
        .
        <br />
        AWBRN is not affiliated with Nintendo or Intelligent Systems.
      </p>
    </Stack>
  );
}

function SignUp() {
  return (
    <RouterButton
      label="Sign up to play"
      search={{ mode: "register" }}
      size="lg"
      to="/auth"
      variant="primary"
      css={styles.go}
    />
  );
}

function Title({ children, id }: { children: ReactNode; id: string }) {
  return (
    <h2 id={id} className={css(styles.sectionTitle)}>
      {children}
    </h2>
  );
}

function MapPlate({ map }: { map: MapCatalogEntry }) {
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <Link params={{ mapId: map.mapId }} to="/maps/$mapId" className={css(styles.map)}>
      <span className={css(styles.mapWell)}>
        <img
          alt=""
          decoding="async"
          height={picture.height}
          loading="lazy"
          src={map.screenshot.full}
          width={picture.width}
          className={css(styles.mapPicture)}
        />
      </span>
      <span className={css(styles.mapName)}>{map.name}</span>
    </Link>
  );
}

const styles = {
  hero: css.raw({
    position: "relative",
    display: "grid",
    // The board has the middle, between the two armies.
    gridTemplateColumns: {
      base: "clamp(296px, 20.5vw, 456px) minmax(0, 1fr) clamp(128px, 9vw, 186px)",
      _tallTablet: "290px minmax(0, 1fr)",
      _upright: "minmax(0, 1fr)",
      _sidewaysNarrow: "180px minmax(0, 1fr)",
      _sidewaysWide: "290px minmax(0, 1fr)",
    },
    gridTemplateRows: { base: "auto minmax(0, 1fr)", _upright: "auto" },
    blockSize: {
      base: "clamp(560px, calc(100svh - {sizes.topBar}), 1400px)",
      _upright: "auto",
      _sideways: "max(320px, calc(100svh - {sizes.topBar}))",
    },
  }),
  titleBox: css.raw({
    display: "flex",
    flexDirection: "column",
    gridColumn: "1",
    gridRow: "1",
    padding: {
      base: "[clamp(24px, 4vh, 56px) 28px 0]",
      _upright: "[7px 14px 8px]",
      _sideways: "[14px 16px 0]",
    },
  }),
  // On a phone the board comes before the rest of the words.
  panel: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "relative",
    gridColumn: "1",
    gridRow: { base: "2", _upright: "3" },
    overflow: "hidden",
    alignItems: "flex-start",
    padding: { base: "[0 28px 28px]", _upright: "[20px 16px 24px]", _sideways: "[0 16px]" },
  }),
  title: css.raw({
    position: "relative",
    color: "inherit",
    fontSize: {
      base: "[clamp(43px, 3.2vw, 72px)]",
      _tallTablet: "[42px]",
      _upright: "[clamp(28px, 9.4vw, 38px)]",
      _sideways: "26",
    },
    overflowWrap: "normal",
    letterSpacing: "-0.035em",
    lineHeight: "0.98",
  }),
  join: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "2",
    position: "relative",
    alignItems: { base: "flex-start", _upright: "stretch" },
    inlineSize: { _upright: "100%" },
    marginBlockStart: { base: "[26px]", _phone: "3", _sidewaysWide: "3" },
  }),
  go: css.raw({
    minBlockSize: { base: "64px", _phone: "50px", _sidewaysWide: "48px" },
    paddingInline: "[26px]",
    fontSize: { base: "[21px]", _phone: "18", _sidewaysWide: "18" },
    fontWeight: "900",
  }),
  learn: css.raw({
    marginBlock: "0",
    color: "inherit",
    textDecorationLine: "underline",
    textAlign: "center",
  }),
  ally: css.raw({
    flexDirection: "column",
    position: "absolute",
    display: { base: "block", _upright: "none", _sideways: "none" },
    insetInlineStart: { base: "58%", _tallTablet: "56%" },
    // Whole where the window is tall, cut by the foot of it where it is not.
    insetBlockStart: {
      base: "max(252px, calc(100% - 380px))",
      _tallTablet: "max(290px, calc(100% - 300px))",
    },
    inlineSize: "0",
    blockSize: "0",
  }),
  enemy: css.raw({
    flexDirection: "column",
    position: "relative",
    gridColumn: "3",
    gridRow: "1 / 3",
    display: { base: "block", _tallTablet: "none", _upright: "none", _sideways: "none" },
    overflow: "hidden",
    minInlineSize: "0",
  }),
  section: css.raw({
    boxSizing: "border-box",
    inlineSize: "100%",
    maxInlineSize: "1720px",
    marginInline: "auto",
    paddingBlockStart: { base: "[88px]", _phone: "[52px]" },
    paddingInline: { base: "8", _phone: "4" },
  }),
  sectionTitle: css.raw({
    color: "text",
    fontSize: { base: "[clamp(34px, 3.4vw, 56px)]", _phone: "[30px]" },
    letterSpacing: "-0.03em",
    lineHeight: "1.02",
    textWrap: "balance",
  }),
  commanders: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "repeat(5, minmax(0, 1fr))", _phone: "repeat(5, 210px)" },
    gap: "[3px]",
    margin: "0",
    marginBlockStart: { base: "7", _phone: "4.5" },
    marginInlineEnd: { base: "0", _phone: "[calc(-1 * 16px)]" },
    padding: "0",
    listStyle: "none",
    // A phone runs them past its edge, to swipe.
    overflowX: { base: "visible", _phone: "auto" },
    scrollbarWidth: "none",
  }),
  commander: css.raw({ display: "flex", flexDirection: "column", minInlineSize: "0" }),
  portrait: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    overflow: "hidden",
    blockSize: { base: "300px", _phone: "230px" },
  }),
  commanderWords: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0.5",
    padding: "[12px 14px 16px]",
    fontSize: "15",
    fontWeight: "600",
    lineHeight: "1.35",
  }),
  commanderName: css.raw({ fontSize: "24", fontStretch: "120%", fontWeight: "900" }),
  power: css.raw({ display: "flex", flexDirection: "column", marginBlockStart: "2.5" }),
  powerName: css.raw({ fontSize: "17", fontWeight: "900" }),
  mapsHead: css.raw({
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    marginBlockEnd: { base: "[22px]", _phone: "4" },
  }),
  maps: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: {
      base: "repeat(6, minmax(0, 1fr))",
      _belowRail: "repeat(3, minmax(0, 1fr))",
      _phone: "repeat(2, minmax(0, 1fr))",
    },
    gap: "[3px]",
  }),
  map: css.raw({
    display: "flex",
    flexDirection: "column",
    minInlineSize: "0",
    backgroundColor: { base: "ink.800", _hover: "ink.700", _active: "ink.700" },
    color: "text",
    textDecoration: "none",
    outline: { base: "none", _focusVisible: "4px solid {colors.text}" },
    outlineOffset: "-4px",
  }),
  mapWell: css.raw({
    flexDirection: "column",
    display: "grid",
    placeItems: "center",
    blockSize: "220px",
    overflow: "hidden",
  }),
  mapPicture: css.raw({ display: "block", maxInlineSize: "none", imageRendering: "pixelated" }),
  mapName: css.raw({
    overflow: "hidden",
    padding: "[10px 12px 12px]",
    fontSize: "15",
    fontWeight: "800",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  closing: css.raw({
    position: "relative",
    overflow: "hidden",
    marginBlockStart: { base: "[104px]", _phone: "[60px]" },
    minBlockSize: { base: "520px", _phone: "560px" },
  }),
  closingWords: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    alignItems: "flex-start",
    gap: "5",
    paddingBlock: { base: "[88px]", _phone: "10" },
    paddingInline: { base: "[max(32px, calc((100% - 1720px) / 2 + 32px))]", _phone: "4" },
  }),
  closingTitle: css.raw({
    maxInlineSize: "9ch",
    color: "inherit",
    fontSize: { base: "[clamp(64px, 7.4vw, 128px)]", _phone: "[46px]" },
    letterSpacing: "-0.035em",
    lineHeight: "0.96",
  }),
  closingText: css.raw({
    margin: "0",
    color: "inherit",
    fontSize: { base: "[21px]", _phone: "17" },
    fontWeight: "650",
  }),
  closingArt: css.raw({
    flexDirection: "column",
    position: "absolute",
    display: "block",
    insetInlineStart: "72%",
    insetBlockStart: { base: "56px", _phone: "300px" },
    inlineSize: "0",
    blockSize: "0",
  }),
  awbw: css.raw({
    margin: "0",
    paddingBlock: { base: "[72px 48px]", _phone: "[44px 28px]" },
    color: "text.secondary",
    fontSize: "14.5",
    textAlign: "center",
  }),
  link: css.raw({
    display: "inline-block",
    paddingBlock: "3",
    marginBlock: "[-12px]",
    color: "text",
    fontWeight: "650",
    textUnderlineOffset: "4px",
  }),
};
