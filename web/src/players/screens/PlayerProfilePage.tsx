import { Heading } from "@astryxdesign/core/Heading";
import { Stack, VStack } from "@astryxdesign/core/Stack";
import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { OPEN_RANKED_POOLS } from "#/matchmaking/ranked_display.ts";
import { fitHeadline } from "#/play/front_shape.ts";
import { headingLooks } from "#/play/headings.ts";
import { HIDDEN_ARMY, seatArmy } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { LocalDay } from "#/ui/LocalDay.tsx";
import { Page } from "#/ui/Page.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { Sheet, SheetHead } from "#/ui/Sheet.tsx";
import { layoutBunting } from "../bunting.ts";
import { Bunting } from "../components/Bunting.tsx";
import { ProfileRename } from "../components/ProfileRename.tsx";
import { Button } from "#/ui/Button.tsx";
import { ProfileCos } from "../components/ProfileCos.tsx";
import { ProfileHistory } from "../components/ProfileHistory.tsx";
import { ProfileOngoing } from "../components/ProfileOngoing.tsx";
import { playerHistoryQueryOptions, playerProfileQueryOptions } from "../players.queries.ts";
import type { PlayerProfile } from "../schemas.ts";

/**
 * A player's profile: how good and how active in one look (the bunting), then
 * what they play now and what they played.
 */
export function PlayerProfilePage({ userId }: { userId: string }) {
  const { data: profile } = useSuspenseQuery(playerProfileQueryOptions(userId));
  const { data: history } = useSuspenseInfiniteQuery(playerHistoryQueryOptions(userId));
  // The loader answers an unknown player with the not-found page.
  if (!profile) return null;
  const hasHistory = (history.pages[0]?.matches.length ?? 0) > 0;
  const hasGames = hasHistory || profile.ongoing.length > 0;

  const ranked = <RankedSheet profile={profile} />;
  const historySlot = hasHistory ? (
    <ProfileHistory userId={userId} />
  ) : hasGames ? null : (
    <EmptySheet
      action={
        profile.isViewer ? (
          <RouterButton label="Pick a fight" to="/" variant="primary" />
        ) : undefined
      }
      title="No games yet"
    />
  );

  return (
    <VStack gap={0}>
      <ProfileHead key={userId} profile={profile} />
      {profile.ongoing.length > 0 ? <ProfileOngoing matches={profile.ongoing} /> : null}
      <Page>
        {ranked}
        {historySlot}
      </Page>
    </VStack>
  );
}

/** The player's name on the ground of the army they lead most, with their commanders. */
function ProfileHead({ profile }: { profile: PlayerProfile }) {
  const lead = profile.cos[0];
  const army = lead ? seatArmy(lead) : HIDDEN_ARMY;
  const code = army.factionCode;
  const [isRenaming, setIsRenaming] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const wasRenaming = useRef(false);

  // The editor takes its focus with it when it closes, so the name gets it.
  useEffect(() => {
    if (wasRenaming.current && !isRenaming) headingRef.current?.focus();
    wasRenaming.current = isRenaming;
  }, [isRenaming]);

  return (
    <header
      {...stylex.props(
        styles.head,
        styles.ground(
          code ? factionColorVar(code, "accent") : awbrnVars.ink200,
          code ? factionColorVar(code, "on") : awbrnVars.ink900,
        ),
      )}
    >
      <Stack aria-hidden="true" as="span" xstyle={styles.art}>
        <CoArt coKey={army.coKey} facing="left" x="0px" y={36} />
      </Stack>
      <VStack gap={2} xstyle={styles.words}>
        {isRenaming ? (
          <ProfileRename name={profile.name} onDone={() => setIsRenaming(false)} />
        ) : (
          /* Focus lands here after a route change (`#/ui/arrivalFocus.ts`). */
          <Heading
            level={1}
            ref={headingRef}
            tabIndex={-1}
            xstyle={[
              styles.name,
              styles.nameSize(
                fitHeadline(profile.name, 760, 88),
                fitHeadline(profile.name, 350, 50),
              ),
            ]}
          >
            {profile.name}
          </Heading>
        )}
        <span {...stylex.props(styles.joined)}>
          Joined <LocalDay at={profile.joinedAt} />
        </span>
        {profile.isViewer && !isRenaming ? (
          <Button
            label="Rename"
            onClick={() => setIsRenaming(true)}
            size="sm"
            variant="secondary"
            xstyle={styles.rename}
          />
        ) : null}
        {profile.cos.length > 0 ? <ProfileCos cos={profile.cos} /> : null}
      </VStack>
    </header>
  );
}

function RankedSheet({ profile }: { profile: PlayerProfile }) {
  const headingId = useId();
  const layout = useMemo(
    () =>
      layoutBunting({
        currentSeason: profile.currentSeason,
        now: profile.loadedAt,
        openPools: OPEN_RANKED_POOLS,
        pools: profile.pools,
        seasons: profile.seasons,
      }),
    [profile],
  );
  if (layout.rows.length === 0) return null;

  return (
    <Sheet aria-labelledby={headingId}>
      <SheetHead>
        <Heading id={headingId} level={2} xstyle={headingLooks.title}>
          Ranked
        </Heading>
      </SheetHead>
      <Bunting layout={layout} />
    </Sheet>
  );
}

const styles = stylex.create({
  head: {
    position: "relative",
    overflow: "hidden",
    minBlockSize: "264px",
    paddingBlock: { default: "24px 28px", [pageLayout.phoneMedia]: "16px 20px" },
    paddingInlineStart: {
      default: `max(${pageLayout.gutterDesktop}, calc((100% - ${pageLayout.standardWidth}) / 2 + ${pageLayout.gutterDesktop}))`,
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
    paddingInlineEnd: { default: "340px", [pageLayout.phoneMedia]: pageLayout.gutterPhone },
  },
  ground: (backgroundColor: string, color: string) => ({ backgroundColor, color }),
  art: {
    position: "absolute",
    insetBlockStart: { default: 0, [pageLayout.phoneMedia]: "64px" },
    insetInlineEnd: {
      default: `max(160px, calc((100% - ${pageLayout.standardWidth}) / 2 + 160px))`,
      [pageLayout.phoneMedia]: "76px",
    },
    inlineSize: 0,
    blockSize: 0,
  },
  words: {
    position: "relative",
    alignItems: "flex-start",
  },
  name: {
    maxInlineSize: "100%",
    overflow: "hidden",
    color: "inherit",
    letterSpacing: "-0.035em",
    lineHeight: 1.15,
    outlineColor: "currentColor",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  nameSize: (desk: number, small: number) => ({
    fontSize: {
      default: `${desk}px`,
      [pageLayout.belowRailMedia]: `${small}px`,
    },
  }),
  // On the army's color, so it takes the ink of the name.
  rename: { borderColor: "currentColor", color: "inherit" },
  joined: {
    fontSize: awbrnVars.text15,
    fontWeight: 700,
  },
});
