/**
 * Ranking a map revision, tagging a map, and taking a map out of the catalog.
 * A rank is a moderator's judgment, signed with a reason. Nobody ranks their
 * own map. An author tags their own map with no record kept; a moderator
 * retagging somebody else's map signs the change with a reason, and so does a
 * moderator hiding a map or putting it back.
 */

import { Divider } from "@astryxdesign/core/Divider";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Stack } from "@astryxdesign/core/Stack";
import { TextArea } from "@astryxdesign/core/TextArea";
import * as stylex from "@stylexjs/stylex";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Actor } from "#/auth/actor.ts";
import { mapHideGrant, mapRankGrant, mapTagGrant } from "#/maps/map_authz.ts";
import { MAP_RANK_FILTERS, sortMapTags } from "#/maps/map_taxonomy.ts";
import { setMapHiddenFn, setMapRankFn, setMapTagsFn } from "#/maps/maps.functions.ts";
import { mapKeys } from "#/maps/maps.keys.ts";
import {
  MAP_RANK_FILTER_LABELS,
  MAP_TAG_LABELS,
  MAP_TAGS,
  MAP_UNRANKED_FILTER,
  type MapCatalogEntry,
  type MapRank,
  type MapRankFilter,
  type MapTag,
} from "#/maps/schemas.ts";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import {
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
} from "#/moderation/schemas.ts";
import { Button } from "#/ui/Button.tsx";
import { Chip, ChipGroup } from "#/ui/Chip.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { Sheet, SheetBody } from "#/ui/Sheet.tsx";

export function MapCurationPanel({ actor, map }: { actor: Actor | null; map: MapCatalogEntry }) {
  const rankGrant = mapRankGrant(map, actor);
  // A moderator who wrote the map holds the role and not the act. That is the
  // one refusal worth drawing, because it is a rule and not an absence.
  const isOwnWork = actor !== null && map.authorUserId === actor.userId;
  const isRankRefused = rankGrant === null && isOwnWork && actor.can({ map: ["rank"] });

  const mayHide = mapHideGrant(actor) !== null;

  if (rankGrant === null && !isRankRefused && !mayHide) return null;

  return (
    <Sheet aria-label="Curation">
      <SheetBody xstyle={[styles.curationBody, styles.stack]}>
        {rankGrant !== null ? (
          <RankBench
            key={`${map.mapId}:${map.revision}`}
            mapId={map.mapId}
            rank={map.rank}
            revision={map.revision}
          />
        ) : isRankRefused ? (
          <ProblemBanner status="info" title="Another moderator ranks the maps you wrote" />
        ) : null}
        {mayHide ? (
          <>
            {rankGrant !== null || isRankRefused ? <Divider /> : null}
            <Stack direction="horizontal" xstyle={styles.end}>
              <MapVisibilityKey hiddenAt={map.hiddenAt} mapId={map.mapId} />
            </Stack>
          </>
        ) : null}
      </SheetBody>
    </Sheet>
  );
}

/**
 * Take a map out of the catalog or put it back. Matches already on it keep
 * playing either way, so the sheet says so.
 *
 * On the map's own page the sheet needs no name. Where several maps are
 * listed, as in the moderation console, `name` puts it on the key and in the
 * sheet's title.
 */
export function MapVisibilityKey({
  hiddenAt,
  mapId,
  name,
  onReload,
  size = "md",
}: {
  hiddenAt: string | null;
  mapId: string;
  name?: string;
  onReload?: () => void;
  size?: "sm" | "md";
}) {
  const queryClient = useQueryClient();
  const isHidden = hiddenAt !== null;

  return (
    <ReasonedActKey
      act={async (reason) => {
        await setMapHiddenFn({ data: { mapId, hidden: !isHidden, reason } });
        await invalidateMap(queryClient);
      }}
      actName={isHidden ? "the map was put back" : "the map was hidden"}
      confirmLabel={isHidden ? "Put back" : "Hide map"}
      description={
        isHidden
          ? "The map returns to the catalog, to search, and to its own page."
          : 'The map leaves the catalog, search, and its own page. Matches already on it keep playing and call it "Hidden map", though a match named after the map keeps its name.'
      }
      isDestructive={!isHidden}
      keyName={name ? `${isHidden ? "Put map back" : "Hide map"} ${name}` : undefined}
      label={
        name
          ? isHidden
            ? "Put map back…"
            : "Hide map…"
          : isHidden
            ? "Put back in the catalog"
            : "Hide from the catalog"
      }
      note={isHidden ? undefined : "You can put it back later."}
      // On the map's own page there is no player to read again, so the key
      // reads the map.
      onReload={onReload ?? (() => void invalidateMap(queryClient))}
      reloadLabel={onReload ? undefined : "Reload map"}
      size={size}
      subject="map"
      title={
        name
          ? isHidden
            ? `Put the map ${name} back?`
            : `Hide the map ${name}?`
          : isHidden
            ? "Put the map back"
            : "Hide the map"
      }
    />
  );
}

function RankBench({
  mapId,
  rank,
  revision,
}: {
  mapId: string;
  rank: MapRank | null;
  revision: number;
}) {
  const queryClient = useQueryClient();
  const current: MapRankFilter = rank ?? MAP_UNRANKED_FILTER;
  // The control holds the rank just set until the refetched map catches up.
  const [chosen, setChosen] = useState<MapRankFilter>(current);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: setMapRankFn,
    onSuccess: async () => {
      setReason("");
      setError(null);
      await invalidateMap(queryClient);
    },
  });

  const isChanged = chosen !== current;

  async function handleSubmit(): Promise<void> {
    if (!isChanged) return;
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError("Give a reason; it is kept with the rank");
      return;
    }
    setError(null);
    try {
      await mutation.mutateAsync({
        data: {
          map: { mapId, revision },
          rank: chosen === MAP_UNRANKED_FILTER ? null : chosen,
          reason: reason.trim(),
        },
      });
    } catch (rankError) {
      setError(writeFailure(rankError, "The rank was not set"));
    }
  }

  return (
    <Stack xstyle={styles.stack}>
      <SegmentedControl
        label="Rank"
        onChange={(next) => {
          setError(null);
          setChosen(next as MapRankFilter);
        }}
        value={chosen}
        xstyle={styles.seg}
      >
        {MAP_RANK_FILTERS.map((option) => (
          <SegmentedControlItem
            key={option}
            label={MAP_RANK_FILTER_LABELS[option]}
            value={option}
          />
        ))}
      </SegmentedControl>
      <TextArea
        isLabelHidden
        label="Reason"
        onChange={(value) => {
          setError(null);
          setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
        }}
        placeholder="Reason"
        rows={2}
        value={reason}
      />
      {error ? <ProblemBanner title={error} /> : null}
      <Stack direction="horizontal" xstyle={styles.end}>
        <Button
          clickAction={handleSubmit}
          isDisabled={!isChanged}
          isLoading={mutation.isPending}
          label="Set rank"
          variant="secondary"
        />
      </Stack>
    </Stack>
  );
}

export function MapTagsKey({ actor, map }: { actor: Actor | null; map: MapCatalogEntry }) {
  const grant = mapTagGrant(map, actor);
  const [isOpen, setIsOpen] = useState(false);
  // The bench stays mounted so the sheet leaves with it, and starts again
  // from the map's tags on each opening.
  const [opening, setOpening] = useState(0);
  if (grant === null) return null;

  return (
    <>
      <Button
        label="Edit tags"
        onClick={() => {
          setOpening((count) => count + 1);
          setIsOpen(true);
        }}
        size="sm"
        variant="secondary"
      />
      <ModalSheet isOpen={isOpen} onOpenChange={setIsOpen} purpose="form" title="Tags">
        <TagBench
          grant={grant}
          key={opening}
          mapId={map.mapId}
          onSaved={() => setIsOpen(false)}
          tags={map.tags}
        />
      </ModalSheet>
    </>
  );
}

function TagBench({
  grant,
  mapId,
  onSaved,
  tags,
}: {
  grant: "owner" | "moderator";
  mapId: string;
  onSaved: () => void;
  tags: readonly MapTag[];
}) {
  const queryClient = useQueryClient();
  const [chosen, setChosen] = useState<MapTag[]>([...tags]);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: setMapTagsFn,
    onSuccess: async () => {
      await invalidateMap(queryClient);
      onSaved();
    },
  });

  const isChanged = !sameTags(chosen, tags);
  const isReasonNeeded = grant === "moderator";

  async function handleSubmit(): Promise<void> {
    if (!isChanged) return;
    if (isReasonNeeded && reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError("Give a reason; it is kept with the change");
      return;
    }
    setError(null);
    try {
      await mutation.mutateAsync({
        data: {
          mapId,
          tags: sortMapTags(chosen),
          ...(isReasonNeeded ? { reason: reason.trim() } : {}),
        },
      });
    } catch (tagError) {
      setError(writeFailure(tagError, "The tags were not saved"));
    }
  }

  return (
    <Stack xstyle={[styles.stack, styles.sheetPad]}>
      <ChipGroup label="Tags">
        {MAP_TAGS.map((tag) => (
          <Chip
            isPressed={chosen.includes(tag)}
            key={tag}
            label={MAP_TAG_LABELS[tag]}
            onPressedChange={(isPressed) => {
              setError(null);
              setChosen(
                sortMapTags(isPressed ? [...chosen, tag] : chosen.filter((item) => item !== tag)),
              );
            }}
          />
        ))}
      </ChipGroup>
      {isReasonNeeded ? (
        <TextArea
          isLabelHidden
          label="Reason"
          onChange={(value) => {
            setError(null);
            setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
          }}
          placeholder="Reason"
          rows={2}
          value={reason}
        />
      ) : null}
      {error ? <ProblemBanner title={error} /> : null}
      <Stack direction="horizontal" xstyle={styles.end}>
        <Button
          clickAction={handleSubmit}
          isDisabled={!isChanged}
          isLoading={mutation.isPending}
          label="Save tags"
          variant="secondary"
        />
      </Stack>
    </Stack>
  );
}

/** A rank changes which filtered sets hold this map, so the whole catalog is dropped. */
async function invalidateMap(queryClient: ReturnType<typeof useQueryClient>): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: mapKeys.all }),
    queryClient.invalidateQueries({ queryKey: moderationKeys.all }),
  ]);
}

function sameTags(left: readonly MapTag[], right: readonly MapTag[]): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function writeFailure(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  if (/forbidden|403/i.test(message)) return "That is not yours to change";
  if (/reason/i.test(message)) return "The change needs a reason";
  return fallback;
}

const styles = stylex.create({
  curationBody: {
    paddingBlockStart: "18px",
  },
  stack: {
    display: "grid",
    gap: "16px",
  },
  sheetPad: {
    padding: "20px",
  },
  seg: {
    inlineSize: "100%",
  },
  end: {
    display: "flex",
    justifyContent: "flex-end",
  },
});
