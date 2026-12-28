/*
 * The visitor's home page, for somebody who has never heard of the game: a match to watch,
 * then what the game has beyond it. It shows only what a new account can reach today.
 */

import { Heading } from "@astryxdesign/core/Heading";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { useInfiniteQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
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
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

const MAP_COUNT = 6;

/** `pageLayout.tabletMedia` without the phones held sideways, which are as wide. */
const TABLET = "@media (721px <= width <= 1180px) and (height >= 500px)";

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

  const blue = styles.ground(factionColorVar("bm", "accent"), factionColorVar("bm", "on"));

  return (
    <VStack gap={0}>
      <section {...stylex.props(styles.hero)}>
        <Stack xstyle={[styles.titleBox, blue]}>
          <Heading level={1} xstyle={styles.title}>
            Advance Wars
          </Heading>
        </Stack>
        <VStack gap={0} xstyle={[styles.panel, blue]}>
          <VStack gap={2} xstyle={styles.join}>
            <SignUp />
          </VStack>
          <Stack aria-hidden="true" as="span" xstyle={styles.ally}>
            <CoArt coKey="rachel" facing="right" x="0px" y={0} />
          </Stack>
        </VStack>
        <WatchStage />
        <Stack
          aria-hidden="true"
          xstyle={[
            styles.enemy,
            styles.ground(factionColorVar("gs", "accent"), factionColorVar("gs", "on")),
          ]}
        >
          <CoArt coKey="andy" facing="left" x="50%" y={24} />
        </Stack>
      </section>

      <section aria-labelledby="commanders" {...stylex.props(styles.section)}>
        <Title id="commanders">Pick one of {coRoster.length} commanders</Title>
        <ul {...stylex.props(styles.commanders)}>
          {COMMANDERS.map(({ code, coKey, everyDay, name, power }) => (
            <li
              key={coKey}
              {...stylex.props(
                styles.commander,
                styles.ground(factionColorVar(code, "accent"), factionColorVar(code, "on")),
              )}
            >
              <Stack
                aria-hidden="true"
                as="span"
                xstyle={[styles.portrait, styles.back(factionColorVar(code, "dark"))]}
              >
                <CoArt coKey={coKey} facing="left" x="50%" y={18} />
              </Stack>
              <VStack gap={0.5} xstyle={styles.commanderWords}>
                <b {...stylex.props(styles.commanderName)}>{name}</b>
                {everyDay}
                <Stack xstyle={styles.power}>
                  <b {...stylex.props(styles.powerName)}>
                    {getCoAbilities(coKey)?.superPower.name}
                  </b>
                  {power}
                </Stack>
              </VStack>
            </li>
          ))}
        </ul>
      </section>

      {maps.length > 0 ? (
        <section aria-labelledby="maps" {...stylex.props(styles.section)}>
          <HStack align="end" justify="between" xstyle={styles.mapsHead}>
            <Title id="maps">Maps</Title>
            <Link to="/maps" {...stylex.props(styles.link)}>
              All maps
            </Link>
          </HStack>
          <Stack xstyle={styles.maps}>
            {maps.map((map) => (
              <MapPlate key={map.mapId} map={map} />
            ))}
          </Stack>
        </section>
      ) : null}

      <section
        aria-labelledby="opponents"
        {...stylex.props(
          styles.closing,
          styles.ground(factionColorVar("os", "accent"), factionColorVar("os", "on")),
        )}
      >
        <VStack xstyle={styles.closingWords}>
          <Heading id="opponents" level={2} xstyle={styles.closingTitle}>
            Play the CPU or people
          </Heading>
          <p {...stylex.props(styles.closingText)}>
            The CPU is Easy, Medium or Hard. Against people, play live or a turn a day.
          </p>
          <SignUp />
        </VStack>
        <Stack aria-hidden="true" as="span" xstyle={styles.closingArt}>
          <CoArt coKey="max" facing="left" x="0px" y={0} />
        </Stack>
      </section>

      <p {...stylex.props(styles.awbw)}>
        From AWBW?{" "}
        <Link to="/replay" {...stylex.props(styles.link)}>
          Open a replay
        </Link>{" "}
        or{" "}
        <Link to="/planner" {...stylex.props(styles.link)}>
          plan a turn
        </Link>
        .
        <br />
        AWBRN is not affiliated with Nintendo or Intelligent Systems.
      </p>
    </VStack>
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
      xstyle={styles.go}
    />
  );
}

function Title({ children, id }: { children: ReactNode; id: string }) {
  return (
    <Heading id={id} level={2} xstyle={styles.sectionTitle}>
      {children}
    </Heading>
  );
}

function MapPlate({ map }: { map: MapCatalogEntry }) {
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <Link params={{ mapId: map.mapId }} to="/maps/$mapId" {...stylex.props(styles.map)}>
      <Stack as="span" xstyle={styles.mapWell}>
        <img
          alt=""
          decoding="async"
          height={picture.height}
          loading="lazy"
          src={map.screenshot.full}
          width={picture.width}
          {...stylex.props(styles.mapPicture)}
        />
      </Stack>
      <span {...stylex.props(styles.mapName)}>{map.name}</span>
    </Link>
  );
}

const styles = stylex.create({
  hero: {
    position: "relative",
    display: "grid",
    // The board has the middle, between the two armies.
    gridTemplateColumns: {
      default: "clamp(296px, 20.5vw, 456px) minmax(0, 1fr) clamp(128px, 9vw, 186px)",
      [TABLET]: "290px minmax(0, 1fr)",
      [pageLayout.uprightPhoneMedia]: "minmax(0, 1fr)",
      [pageLayout.sidewaysPhoneMedia]: "180px minmax(0, 1fr)",
      [pageLayout.sidewaysWidePhoneMedia]: "290px minmax(0, 1fr)",
    },
    gridTemplateRows: { default: "auto minmax(0, 1fr)", [pageLayout.uprightPhoneMedia]: "auto" },
    blockSize: {
      default: `clamp(560px, calc(100svh - ${pageLayout.topBarHeight}), 1400px)`,
      [pageLayout.uprightPhoneMedia]: "auto",
      [pageLayout.sidewaysMedia]: `max(320px, calc(100svh - ${pageLayout.topBarHeight}))`,
    },
  },
  titleBox: {
    gridColumn: "1",
    gridRow: "1",
    padding: {
      default: "clamp(24px, 4vh, 56px) 28px 0",
      [pageLayout.uprightPhoneMedia]: "7px 14px 8px",
      [pageLayout.sidewaysMedia]: "14px 16px 0",
    },
  },
  // On a phone the board comes before the rest of the words.
  panel: {
    position: "relative",
    gridColumn: "1",
    gridRow: { default: "2", [pageLayout.uprightPhoneMedia]: "3" },
    overflow: "hidden",
    alignItems: "flex-start",
    padding: {
      default: "0 28px 28px",
      [pageLayout.uprightPhoneMedia]: "20px 16px 24px",
      [pageLayout.sidewaysMedia]: "0 16px",
    },
  },
  title: {
    position: "relative",
    color: "inherit",
    fontSize: {
      default: "clamp(43px, 3.2vw, 72px)",
      [TABLET]: "42px",
      [pageLayout.uprightPhoneMedia]: "clamp(28px, 9.4vw, 38px)",
      [pageLayout.sidewaysMedia]: "26px",
    },
    overflowWrap: "normal",
    letterSpacing: "-0.035em",
    lineHeight: 0.98,
  },
  join: {
    position: "relative",
    alignItems: { default: "flex-start", [pageLayout.uprightPhoneMedia]: "stretch" },
    inlineSize: { default: null, [pageLayout.uprightPhoneMedia]: "100%" },
    marginBlockStart: {
      default: "26px",
      [pageLayout.phoneMedia]: "12px",
      [pageLayout.sidewaysWidePhoneMedia]: "12px",
    },
  },
  go: {
    minBlockSize: {
      default: "64px",
      [pageLayout.phoneMedia]: "50px",
      [pageLayout.sidewaysWidePhoneMedia]: "48px",
    },
    paddingInline: "26px",
    fontSize: {
      default: "21px",
      [pageLayout.phoneMedia]: "18px",
      [pageLayout.sidewaysWidePhoneMedia]: "18px",
    },
    fontWeight: 900,
  },
  ally: {
    position: "absolute",
    display: {
      default: "block",
      [pageLayout.uprightPhoneMedia]: "none",
      [pageLayout.sidewaysMedia]: "none",
    },
    insetInlineStart: { default: "58%", [TABLET]: "56%" },
    // Whole where the window is tall, cut by the foot of it where it is not.
    insetBlockStart: {
      default: "max(252px, calc(100% - 380px))",
      [TABLET]: "max(290px, calc(100% - 300px))",
    },
    inlineSize: 0,
    blockSize: 0,
  },
  enemy: {
    position: "relative",
    gridColumn: "3",
    gridRow: "1 / 3",
    display: {
      default: "block",
      [TABLET]: "none",
      [pageLayout.uprightPhoneMedia]: "none",
      [pageLayout.sidewaysMedia]: "none",
    },
    overflow: "hidden",
    minInlineSize: 0,
  },
  section: {
    boxSizing: "border-box",
    inlineSize: "100%",
    maxInlineSize: "1720px",
    marginInline: "auto",
    paddingBlockStart: { default: "88px", [pageLayout.phoneMedia]: "52px" },
    paddingInline: {
      default: pageLayout.gutterDesktop,
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
  },
  sectionTitle: {
    color: awbrnVars.textOnInkStrong,
    fontSize: { default: "clamp(34px, 3.4vw, 56px)", [pageLayout.phoneMedia]: "30px" },
    letterSpacing: "-0.03em",
    lineHeight: 1.02,
    textWrap: "balance",
  },
  commanders: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(5, minmax(0, 1fr))",
      [pageLayout.phoneMedia]: "repeat(5, 210px)",
    },
    gap: "3px",
    margin: 0,
    marginBlockStart: { default: "28px", [pageLayout.phoneMedia]: "18px" },
    marginInlineEnd: {
      default: 0,
      [pageLayout.phoneMedia]: `calc(-1 * ${pageLayout.gutterPhone})`,
    },
    padding: 0,
    listStyle: "none",
    // A phone runs them past its edge, to swipe.
    overflowX: { default: "visible", [pageLayout.phoneMedia]: "auto" },
    scrollbarWidth: "none",
  },
  commander: {
    display: "flex",
    flexDirection: "column",
    minInlineSize: 0,
  },
  ground: (backgroundColor: string, color: string) => ({ backgroundColor, color }),
  back: (backgroundColor: string) => ({ backgroundColor }),
  portrait: {
    position: "relative",
    overflow: "hidden",
    blockSize: { default: "300px", [pageLayout.phoneMedia]: "230px" },
  },
  commanderWords: {
    padding: "12px 14px 16px",
    fontSize: awbrnVars.text15,
    fontWeight: 600,
    lineHeight: 1.35,
  },
  commanderName: {
    fontSize: "24px",
    fontStretch: "120%",
    fontWeight: 900,
  },
  power: {
    marginBlockStart: "10px",
  },
  powerName: {
    fontSize: awbrnVars.text17,
    fontWeight: 900,
  },
  mapsHead: {
    marginBlockEnd: { default: "22px", [pageLayout.phoneMedia]: "16px" },
  },
  maps: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(6, minmax(0, 1fr))",
      [pageLayout.belowRailMedia]: "repeat(3, minmax(0, 1fr))",
      [pageLayout.phoneMedia]: "repeat(2, minmax(0, 1fr))",
    },
    gap: "3px",
  },
  map: {
    display: "flex",
    flexDirection: "column",
    minInlineSize: 0,
    backgroundColor: {
      default: awbrnVars.ink800,
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.ink700 },
      ":active": awbrnVars.ink700,
    },
    color: awbrnVars.textOnInkStrong,
    textDecoration: "none",
    outline: { default: "none", ":focus-visible": `4px solid ${awbrnVars.textOnInkStrong}` },
    outlineOffset: "-4px",
  },
  mapWell: {
    display: "grid",
    placeItems: "center",
    blockSize: "220px",
    overflow: "hidden",
  },
  mapPicture: {
    display: "block",
    maxInlineSize: "none",
    imageRendering: "pixelated",
  },
  mapName: {
    overflow: "hidden",
    padding: "10px 12px 12px",
    fontSize: awbrnVars.text15,
    fontWeight: 800,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  closing: {
    position: "relative",
    overflow: "hidden",
    marginBlockStart: { default: "104px", [pageLayout.phoneMedia]: "60px" },
    minBlockSize: { default: "520px", [pageLayout.phoneMedia]: "560px" },
  },
  closingWords: {
    position: "relative",
    alignItems: "flex-start",
    gap: "20px",
    paddingBlock: { default: "88px", [pageLayout.phoneMedia]: "40px" },
    paddingInline: {
      default: `max(${pageLayout.gutterDesktop}, calc((100% - 1720px) / 2 + ${pageLayout.gutterDesktop}))`,
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
  },
  closingTitle: {
    maxInlineSize: "9ch",
    color: "inherit",
    fontSize: { default: "clamp(64px, 7.4vw, 128px)", [pageLayout.phoneMedia]: "46px" },
    letterSpacing: "-0.035em",
    lineHeight: 0.96,
  },
  closingText: {
    margin: 0,
    color: "inherit",
    fontSize: { default: "21px", [pageLayout.phoneMedia]: "17px" },
    fontWeight: 650,
  },
  closingArt: {
    position: "absolute",
    display: "block",
    insetInlineStart: "72%",
    insetBlockStart: { default: "56px", [pageLayout.phoneMedia]: "300px" },
    inlineSize: 0,
    blockSize: 0,
  },
  awbw: {
    margin: 0,
    paddingBlock: { default: "72px 48px", [pageLayout.phoneMedia]: "44px 28px" },
    color: awbrnVars.textOnInkSecondary,
    fontSize: awbrnVars.text14_5,
    textAlign: "center",
  },
  link: {
    display: "inline-block",
    paddingBlock: "12px",
    marginBlock: "-12px",
    color: awbrnVars.textOnInkStrong,
    fontWeight: 650,
    textUnderlineOffset: "4px",
  },
});
