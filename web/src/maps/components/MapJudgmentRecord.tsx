/**
 * A map's rank, retag and hide history, newest first. A rank names a revision
 * and a tag or a hide names the map, so both log subjects are read and merged. Hidden while
 * empty: the medal already says a map was never ranked.
 */

import { Skeleton } from "#/ui/Skeleton.tsx";
import { Tag } from "#/ui/Tag.tsx";
import { useQueries } from "@tanstack/react-query";
import type { Actor } from "#/auth/actor.ts";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import {
  MAP_RANKS,
  MAP_TAG_LABELS,
  type MapCatalogEntry,
  type MapRank,
  type MapTag,
} from "#/maps/schemas.ts";
import { moderationLogQueryOptions } from "#/moderation/moderation.queries.ts";
import type { ModerationLogEntry } from "#/moderation/schemas.ts";
import { Banner } from "#/ui/Banner.tsx";
import { LocalDay } from "#/ui/LocalDay.tsx";
import { Sheet, SheetBody, SheetHead } from "#/ui/Sheet.tsx";
import { css } from "#styled/css";
import { oneLine } from "#/ui/clip.ts";

const RECORD_LIMIT = 10;

export function MapJudgmentRecord({ actor, map }: { actor: Actor | null; map: MapCatalogEntry }) {
  const mayRead = actor?.can({ moderation: ["read-log"] }) ?? false;

  const queries = useQueries({
    queries: [
      {
        ...moderationLogQueryOptions({
          limit: RECORD_LIMIT,
          subjectType: "map",
          subjectId: map.mapId,
        }),
        enabled: mayRead,
      },
      {
        ...moderationLogQueryOptions({
          limit: RECORD_LIMIT,
          subjectType: "map_revision",
          subjectId: `${map.mapId}:${map.revision}`,
        }),
        enabled: mayRead,
      },
    ],
  });

  if (!mayRead) return null;

  const isPending = queries.some((query) => query.isPending);
  // A log that could not be read is not a log with nothing in it.
  const isFailed = queries.some((query) => query.isError);
  const entries = queries
    .flatMap((query) => query.data?.actions ?? [])
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, RECORD_LIMIT);

  if (!isPending && !isFailed && entries.length === 0) return null;

  return (
    <Sheet aria-labelledby="map-record">
      <SheetHead>
        <h2 className={css({ textStyle: "h3" })} id="map-record">
          Record
        </h2>
      </SheetHead>
      {isFailed ? (
        <SheetBody>
          <Banner
            onRetry={() => Promise.all(queries.map((query) => query.refetch()))}
            title="Record failed to load"
          />
        </SheetBody>
      ) : isPending ? (
        <SheetBody>
          <Skeleton height={52} />
        </SheetBody>
      ) : (
        <ol className={css(styles.list)}>
          {entries.map((entry) => (
            <RecordEntry entry={entry} key={entry.id} />
          ))}
        </ol>
      )}
    </Sheet>
  );
}

function RecordEntry({ entry }: { entry: ModerationLogEntry }) {
  const isDated = !Number.isNaN(Date.parse(entry.createdAt));

  return (
    <li className={css(styles.entry)}>
      <div className={css(styles.body)}>
        <div className={css(styles.what)}>
          <Change entry={entry} />
        </div>
        {entry.reason ? <p className={css(styles.reason)}>&ldquo;{entry.reason}&rdquo;</p> : null}
        <span className={css(styles.who, oneLine)}>
          {entry.actorName}
          {isDated ? (
            <>
              , <LocalDay at={entry.createdAt} />
            </>
          ) : null}
        </span>
      </div>
    </li>
  );
}

/**
 * The change an entry made, as marks. The details are written by the act
 * itself and are read defensively, so an entry shaped differently than
 * expected still says what it was.
 */
function Change({ entry }: { entry: ModerationLogEntry }) {
  const details = entry.details ?? {};

  if (entry.action === "map.rank") {
    const before = asRank(details.before);
    const after = asRank(details.after);
    return (
      <>
        <MapRankMedal isUnrankedShown rank={after} size="xs" />
        {before !== null || after === null ? (
          <b>
            {before ?? "Unranked"} &rarr; {after ?? "Unranked"}
          </b>
        ) : null}
      </>
    );
  }

  if (entry.action === "map.retag") {
    const after = Array.isArray(details.after) ? details.after.map(String) : [];
    if (after.length === 0) return <b>Tags cleared</b>;
    return (
      <>
        {after.map((tag) => (
          <Tag key={tag}>{MAP_TAG_LABELS[tag as MapTag] ?? tag}</Tag>
        ))}
      </>
    );
  }

  if (entry.action === "map.hide") return <b>Hidden from the catalog</b>;
  if (entry.action === "map.unhide") return <b>Put back in the catalog</b>;

  return <b>{entry.action}</b>;
}

function asRank(value: unknown): MapRank | null {
  return typeof value === "string" && (MAP_RANKS as readonly string[]).includes(value)
    ? (value as MapRank)
    : null;
}

const styles = {
  list: css.raw({
    display: "flex",
    flexDirection: "column",
    margin: "0",
    paddingBlock: "[0 8px]",
    paddingInline: { base: "5", _phone: "4" },
    listStyle: "none",
  }),
  entry: css.raw({
    flexDirection: "column",
    display: "grid",
    paddingBlock: "3",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  body: css.raw({ display: "grid", gap: "1", minInlineSize: "0" }),
  what: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "[6px 8px]",
    minBlockSize: "26px",
  }),
  reason: css.raw({
    margin: "0",
    color: "text.secondary",
    fontSize: "13",
    lineHeight: "1.4",
    textWrap: "pretty",
  }),
  who: css.raw({ fontSize: "13", lineHeight: "1.4" }),
};
