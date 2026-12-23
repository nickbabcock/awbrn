/*
 * The visitor's home page. It shows only what a new account can reach today.
 */

import { Heading } from "@astryxdesign/core/Heading";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { useInfiniteQuery, useSuspenseInfiniteQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { useMemo } from "react";
import { byRank, duelMaps } from "#/home/home_maps.ts";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { matchesBrowseQueryOptions } from "#/matches/matches.queries.ts";
import { Bout } from "#/play/Bout.tsx";
import { FrontLine, type FrontArmy } from "#/play/FrontLine.tsx";
import { LobbyBout } from "#/play/LobbyBout.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { quietKey } from "#/ui/quietKey.ts";

/** One lobby stands among the ways to play. */
const LOBBY_COUNT = 1;

export function Landing() {
  const { data } = useInfiniteQuery(rankedMapsQueryOptions());
  const { data: browse } = useSuspenseInfiniteQuery(matchesBrowseQueryOptions());
  const maps = useMemo(() => {
    const catalog = data?.pages.flatMap((page) => page.maps) ?? [];
    return [...new Set([...duelMaps(catalog), ...byRank(catalog)])];
  }, [data]);
  const lobbies = browse.pages.flatMap((page) => page.matches).slice(0, LOBBY_COUNT);
  const pictured = (index: number) => maps[index % maps.length] ?? null;

  return (
    <VStack gap={0}>
      <FrontLine
        call={
          <HStack xstyle={styles.call}>
            <VStack gap={1}>
              <Heading level={2} xstyle={styles.what}>
                Advance Wars in your browser
              </Heading>
              <p {...stylex.props(styles.how)}>
                Play people or the CPU, live or a turn a day, on a phone or at a desk.
              </p>
            </VStack>
            <RouterButton
              data-go=""
              label="Create account"
              search={{ mode: "register" }}
              size="lg"
              to="/auth"
              variant="primary"
              xstyle={styles.go}
            />
          </HStack>
        }
        far={{ coKey: "olaf", factionCode: "bm" }}
        map={pictured(0)}
        near={{ coKey: "andy", factionCode: "os" }}
        title="Your move"
      />
      <section aria-label="Ways to play" {...stylex.props(styles.ways)}>
        {lobbies.map((lobby) => (
          <LobbyBout key={lobby.matchId} lobby={lobby} viewerId={null} />
        ))}
        <Way
          army={{ coKey: "sami", factionCode: "ge" }}
          label="Browse maps"
          map={pictured(1)}
          name="The maps you know"
          note="Curated from AWBW, ranked S to C"
          to="/maps"
        />
        <Way
          army={{ coKey: "hawke", factionCode: "bh" }}
          label="Open a replay"
          map={pictured(2)}
          name="Your AWBW replays"
          note="The file stays on your device"
          to="/replay"
        />
        <Way
          army={{ coKey: "sonja", factionCode: "yc" }}
          label="Plan a turn"
          map={pictured(3)}
          name="Try it first"
          note="Move both sides, from any position"
          to="/planner"
        />
      </section>
    </VStack>
  );
}

function Way({
  army,
  label,
  map,
  name,
  note,
  to,
}: {
  army: FrontArmy;
  label: string;
  map: MapCatalogEntry | null;
  name: string;
  note: string;
  to: "/maps" | "/replay" | "/planner";
}) {
  return (
    <Bout
      action={<RouterButton label={label} to={to} variant="secondary" xstyle={quietKey.outline} />}
      army={army}
      isArmyNamed={false}
      map={map}
      name={name}
      note={note}
    />
  );
}

const styles = stylex.create({
  call: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) auto",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    alignItems: "center",
    gap: { default: "22px", [pageLayout.phoneMedia]: "14px" },
  },
  what: {
    color: "inherit",
    fontSize: "20px",
    fontStretch: "105%",
    fontWeight: 900,
    letterSpacing: 0,
  },
  how: {
    margin: 0,
    color: awbrnVars.textOnInk,
    fontSize: awbrnVars.text15,
    fontWeight: 500,
    lineHeight: 1.4,
  },
  go: {
    minBlockSize: { default: "78px", [pageLayout.phoneMedia]: "58px" },
    paddingInline: "24px",
    fontSize: "21px",
  },
  ways: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(auto-fit, minmax(300px, 1fr))",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    gap: "3px",
    paddingBlockStart: { default: 0, [pageLayout.phoneMedia]: "3px" },
  },
});
