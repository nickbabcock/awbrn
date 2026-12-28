import { useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { OPEN_RANKED_POOLS } from "#/matchmaking/ranked_display.ts";
import { fitHeadline } from "#/play/front_shape.ts";
import { HIDDEN_ARMY, seatArmy } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/links.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { LocalDay } from "#/ui/LocalDay.tsx";
import { Page } from "#/ui/Page.tsx";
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
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";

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
    <Stack gap="0">
      <ProfileHead key={userId} profile={profile} />
      {profile.ongoing.length > 0 ? <ProfileOngoing matches={profile.ongoing} /> : null}
      <Page>
        {ranked}
        {historySlot}
      </Page>
    </Stack>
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
      data-army={code ?? undefined}
      className={css(styles.head, {
        backgroundColor: { base: "army.accent", _noArmy: "ink.200" },
        color: { base: "army.on", _noArmy: "ink.900" },
      })}
    >
      <span aria-hidden="true" className={css(styles.art)}>
        <CoArt coKey={army.coKey} facing="left" x="0px" y={36} />
      </span>
      <div className={css(styles.words)}>
        {isRenaming ? (
          <ProfileRename name={profile.name} onDone={() => setIsRenaming(false)} />
        ) : (
          /* Focus lands here after a route change (`#/ui/arrivalFocus.ts`). */
          <h1
            ref={headingRef}
            tabIndex={-1}
            className={css(styles.name, styles.nameSize)}
            style={{
              "--desk": fitHeadline(profile.name, 760, 88),
              "--small": fitHeadline(profile.name, 350, 50),
            }}
          >
            {profile.name}
          </h1>
        )}
        <span className={css(styles.joined)}>
          Joined <LocalDay at={profile.joinedAt} />
        </span>
        {profile.isViewer && !isRenaming ? (
          <Button
            label="Rename"
            onClick={() => setIsRenaming(true)}
            size="sm"
            variant="secondary"
            css={styles.rename}
          />
        ) : null}
        {profile.cos.length > 0 ? <ProfileCos cos={profile.cos} /> : null}
      </div>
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
        <h2 className={css({ textStyle: "h3" })} id={headingId}>
          Ranked
        </h2>
      </SheetHead>
      <Bunting layout={layout} />
    </Sheet>
  );
}

const styles = {
  head: css.raw({
    position: "relative",
    overflow: "hidden",
    minBlockSize: "264px",
    paddingBlock: { base: "[24px 28px]", _phone: "[16px 20px]" },
    paddingInlineStart: {
      base: "[max(32px, calc((100% - {sizes.page}) / 2 + 32px))]",
      _phone: "4",
    },
    paddingInlineEnd: { base: "[340px]", _phone: "4" },
  }),
  art: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlockStart: { base: "0", _phone: "64px" },
    insetInlineEnd: { base: "max(160px, calc((100% - {sizes.page}) / 2 + 160px))", _phone: "76px" },
    inlineSize: "0",
    blockSize: "0",
  }),
  words: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "2",
    position: "relative",
    alignItems: "flex-start",
  }),
  name: css.raw({
    maxInlineSize: "100%",
    overflow: "hidden",
    color: "inherit",
    letterSpacing: "-0.035em",
    lineHeight: "1.15",
    outlineColor: "currentColor",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  nameSize: css.raw({
    fontSize: { base: "[calc(var(--desk) * 1px)]", _belowRail: "[calc(var(--small) * 1px)]" },
  }),
  // On the army's color, so it takes the ink of the name.
  rename: css.raw({ borderColor: "currentColor", color: "inherit" }),
  joined: css.raw({ fontSize: "15", fontWeight: "700" }),
};
