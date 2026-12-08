/**
 * The moderation console: find a player, then act on them and on what they
 * put on public pages. Every act asks for a reason, and every act lands in
 * the moderation log, which the console shows beside it.
 *
 * Staff only. The route turns everybody else away, and each server function
 * behind the console asks for the role again.
 */

import { Heading } from "@astryxdesign/core/Heading";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Table, proportional } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { mayGrant, outranks, ROLE_NAMES, type RoleName } from "#/auth/access.ts";
import { useActor } from "#/auth/useActor.ts";
import { MapVisibilityKey } from "#/maps/components/MapCurationPanel.tsx";
import { CloseLobbyKey } from "#/moderation/components/CloseLobbyKey.tsx";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { banUserFn, setUserRoleFn, unbanUserFn } from "#/moderation/moderation.functions.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import {
  moderationLogQueryOptions,
  moderationPlayerQueryOptions,
  moderationPlayersQueryOptions,
} from "#/moderation/moderation.queries.ts";
import { failureStatus, moderationFailure } from "#/moderation/moderation_failure.ts";
import {
  MODERATION_PLAYER_QUERY_MAX_LENGTH,
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
  type ModerationLogEntry,
  type ModerationPlayer,
  type ModerationPlayerDetail,
} from "#/moderation/schemas.ts";
import { RouterButton, RouterTextLink } from "#/ui/astryx-links.tsx";
import { Button } from "#/ui/Button.tsx";
import { EmptySheet, ProblemBanner } from "#/ui/EmptySheet.tsx";
import { Page, PageHeader } from "#/ui/Page.tsx";
import { Sheet, SheetBody, SheetHead } from "#/ui/Sheet.tsx";

/** How many acts the console's front page lists. */
export const RECENT_LOG_LIMIT = 25;

/** The ban lengths a moderator picks from, in seconds. Permanent has none. */
const BAN_LENGTHS = [
  { value: "1d", label: "1 day", seconds: 86_400 },
  { value: "7d", label: "7 days", seconds: 7 * 86_400 },
  { value: "30d", label: "30 days", seconds: 30 * 86_400 },
  { value: "permanent", label: "Permanent", seconds: undefined },
] as const;

const ROLE_LABELS: Record<RoleName, string> = {
  user: "Player",
  moderator: "Moderator",
  admin: "Admin",
};

const ACTION_LABELS: Record<ModerationLogEntry["action"], string> = {
  "map.rank": "Ranked a map",
  "map.retag": "Retagged a map",
  "map.hide": "Hid a map",
  "map.unhide": "Put a map back",
  "match.void": "Voided a match",
  "match.close": "Closed a lobby",
  "user.ban": "Banned",
  "user.unban": "Unbanned",
  "user.set-role": "Changed role",
};

export function ModerationPage({ player, query }: { player: string | null; query: string | null }) {
  return (
    <Page>
      <PageHeader title="Moderation" />
      <PlayerLookup query={query} />
      {player ? <PlayerCase key={player} userId={player} /> : <RecentLog />}
    </Page>
  );
}

function PlayerLookup({ query }: { query: string | null }) {
  const navigate = useNavigate();
  const [typed, setTyped] = useState(query ?? "");
  const results = useQuery({
    ...moderationPlayersQueryOptions(query ?? ""),
    enabled: query !== null,
  });

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    const text = typed.trim();
    void navigate({ to: "/moderation", search: text ? { q: text } : {} });
  }

  return (
    <Sheet aria-labelledby="moderation-lookup">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-lookup" level={3}>
          Find a player
        </Heading>
      </SheetHead>
      <SheetBody>
        <HStack align="end" as="form" gap={2} onSubmit={handleSubmit}>
          <StackItem size="fill">
            <TextInput
              autoComplete="off"
              enterKeyHint="search"
              hasAutoCorrect={false}
              hasClear
              label="Name or id"
              onChange={(value) => setTyped(value.slice(0, MODERATION_PLAYER_QUERY_MAX_LENGTH))}
              type="search"
              value={typed}
            />
          </StackItem>
          <Button label="Find" type="submit" variant="ink" />
        </HStack>
        {query === null ? null : results.isError ? (
          <ProblemBanner title="The lookup failed" />
        ) : results.isPending ? (
          <Skeleton height={96} />
        ) : results.data.players.length === 0 ? (
          <Text type="supporting">Nobody by that name or id.</Text>
        ) : (
          <PlayerTable players={results.data.players} query={query} />
        )}
      </SheetBody>
    </Sheet>
  );
}

function PlayerTable({ players, query }: { players: ModerationPlayer[]; query: string }) {
  return (
    <Table
      columns={[
        {
          key: "name",
          header: "Player",
          width: proportional(2),
          renderCell: (row) => (
            <RouterTextLink search={{ q: query, player: row.id }} to="/moderation">
              {row.name}
            </RouterTextLink>
          ),
        },
        { key: "role", header: "Role", renderCell: (row) => <RoleToken role={row.role} /> },
        {
          key: "banned",
          header: "Standing",
          renderCell: (row) => <StandingToken banned={row.banned} />,
        },
        { key: "joinedAt", header: "Joined", renderCell: (row) => formatDay(row.joinedAt) },
      ]}
      data={asRows(players)}
      density="compact"
      idKey="id"
    />
  );
}

function PlayerCase({ userId }: { userId: string }) {
  const actor = useActor();
  const detailQuery = useQuery(moderationPlayerQueryOptions(userId));

  if (detailQuery.isPending) return <Skeleton height={240} />;
  if (detailQuery.isError) {
    return failureStatus(detailQuery.error) === 404 ? (
      <EmptySheet title="No player has that id" />
    ) : (
      <ProblemBanner title="The player failed to load" />
    );
  }

  const detail = detailQuery.data;
  // Staff act only on those below them, which the server enforces; the forms
  // are left out for anyone else so a moderator is not offered a refusal.
  const isBelowViewer = outranks(actor?.role, detail.player.role);
  const mayChangeRole = isBelowViewer && (actor?.can({ user: ["set-role"] }) ?? false);

  return (
    <VStack gap={6}>
      <Standing detail={detail} />
      {!isBelowViewer ? (
        <ProblemBanner
          status="info"
          title="Staff at or above your rank are changed by an owner, not from here"
        />
      ) : detail.player.banned ? (
        <UnbanForm player={detail.player} />
      ) : (
        <BanForm player={detail.player} />
      )}
      {mayChangeRole && actor ? <RoleForm grantorRole={actor.role} player={detail.player} /> : null}
      <PlayerMaps detail={detail} />
      <PlayerLobbies detail={detail} />
      <PlayerLog userId={userId} />
    </VStack>
  );
}

function Standing({ detail }: { detail: ModerationPlayerDetail }) {
  const { player } = detail;
  return (
    <Sheet aria-labelledby="moderation-player">
      <SheetHead
        actions={
          <RouterButton
            label="Profile"
            params={{ playerId: player.id }}
            size="sm"
            to="/players/$playerId"
            variant="secondary"
          />
        }
      >
        <Heading accessibilityLevel={2} id="moderation-player" level={3}>
          {player.name}
        </Heading>
      </SheetHead>
      <SheetBody>
        <MetadataList>
          <MetadataListItem label="Id">{player.id}</MetadataListItem>
          <MetadataListItem label="Role">
            <RoleToken role={player.role} />
          </MetadataListItem>
          <MetadataListItem label="Standing">
            <StandingToken banned={player.banned} />
          </MetadataListItem>
          {player.banReason !== null ? (
            <MetadataListItem label={player.banned ? "Public reason" : "Last public reason"}>
              {player.banReason}
            </MetadataListItem>
          ) : null}
          {player.banned ? (
            <MetadataListItem label="Ban ends">
              {player.banExpires ? formatWhen(player.banExpires) : "Never"}
            </MetadataListItem>
          ) : null}
          <MetadataListItem label="Joined">{formatDay(player.joinedAt)}</MetadataListItem>
        </MetadataList>
      </SheetBody>
    </Sheet>
  );
}

function BanForm({ player }: { player: ModerationPlayer }) {
  const queryClient = useQueryClient();
  const [publicReason, setPublicReason] = useState("");
  const [reason, setReason] = useState("");
  const [length, setLength] = useState<(typeof BAN_LENGTHS)[number]["value"]>("7d");
  const [error, setError] = useState<string | null>(null);

  async function handleBan(): Promise<void> {
    if (publicReason.trim().length < 3) {
      setError("Give a public reason, in a few words");
      return;
    }
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError("Give a reason for the record");
      return;
    }
    setError(null);
    try {
      await banUserFn({
        data: {
          userId: player.id,
          publicReason: publicReason.trim(),
          reason: reason.trim(),
          expiresInSeconds: BAN_LENGTHS.find((option) => option.value === length)?.seconds,
        },
      });
      setPublicReason("");
      setReason("");
      await queryClient.invalidateQueries({ queryKey: moderationKeys.all });
    } catch (banError) {
      setError(moderationFailure(banError, "The ban did not go through"));
    }
  }

  return (
    <Sheet aria-labelledby="moderation-ban">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-ban" level={3}>
          Ban
        </Heading>
      </SheetHead>
      <SheetBody>
        <TextInput
          description="Stored with the ban as the reason the player is given. Sign-in does not show it yet."
          label="Public reason"
          onChange={(value) => {
            setError(null);
            setPublicReason(value.slice(0, 200));
          }}
          value={publicReason}
          width="100%"
        />
        <TextArea
          description="Kept in the moderation log. The player never sees it."
          label="Reason"
          onChange={(value) => {
            setError(null);
            setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
          }}
          rows={2}
          value={reason}
        />
        <Selector
          label="Length"
          onChange={(value) => setLength(value as typeof length)}
          options={BAN_LENGTHS.map(({ value, label }) => ({ value, label }))}
          value={length}
        />
        {error ? <ProblemBanner title={error} /> : null}
        <HStack justify="end">
          <Button clickAction={handleBan} label="Ban player" variant="destructive" />
        </HStack>
      </SheetBody>
    </Sheet>
  );
}

function UnbanForm({ player }: { player: ModerationPlayer }) {
  const queryClient = useQueryClient();
  return (
    <Sheet aria-labelledby="moderation-unban">
      <SheetHead
        actions={
          <ReasonedActKey
            act={async (reason) => {
              await unbanUserFn({ data: { userId: player.id, reason } });
              await queryClient.invalidateQueries({ queryKey: moderationKeys.all });
            }}
            confirmLabel="Unban"
            description="The player can sign in and play again at once."
            label="Unban"
            title="Unban the player"
          />
        }
      >
        <Heading accessibilityLevel={2} id="moderation-unban" level={3}>
          Banned
        </Heading>
      </SheetHead>
    </Sheet>
  );
}

function RoleForm({ grantorRole, player }: { grantorRole: string; player: ModerationPlayer }) {
  const queryClient = useQueryClient();
  const current = ROLE_NAMES.find((role) => role === player.role) ?? "user";
  const [role, setRole] = useState<RoleName>(current);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleSave(): Promise<void> {
    if (reason.trim().length < MODERATION_REASON_MIN_LENGTH) {
      setError("Give a reason for the record");
      return;
    }
    setError(null);
    try {
      await setUserRoleFn({ data: { userId: player.id, role, reason: reason.trim() } });
      setReason("");
      await queryClient.invalidateQueries({ queryKey: moderationKeys.all });
    } catch (roleError) {
      setError(moderationFailure(roleError, "The role was not changed"));
    }
  }

  return (
    <Sheet aria-labelledby="moderation-role">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-role" level={3}>
          Role
        </Heading>
      </SheetHead>
      <SheetBody>
        <Selector
          label="Role"
          onChange={(value) => {
            setError(null);
            setRole(value as RoleName);
          }}
          options={ROLE_NAMES.filter((name) => mayGrant(grantorRole, name)).map((name) => ({
            value: name,
            label: ROLE_LABELS[name],
          }))}
          value={role}
        />
        <TextArea
          description="Kept in the moderation log."
          label="Reason"
          onChange={(value) => {
            setError(null);
            setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
          }}
          rows={2}
          value={reason}
        />
        {error ? <ProblemBanner title={error} /> : null}
        <HStack justify="end">
          <Button
            clickAction={handleSave}
            isDisabled={role === current}
            label="Change role"
            variant="ink"
          />
        </HStack>
      </SheetBody>
    </Sheet>
  );
}

function PlayerMaps({ detail }: { detail: ModerationPlayerDetail }) {
  return (
    <Sheet aria-labelledby="moderation-maps">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-maps" level={3}>
          Maps
        </Heading>
      </SheetHead>
      <SheetBody>
        {detail.maps.length === 0 ? (
          <Text type="supporting">No maps.</Text>
        ) : (
          <Table
            columns={[
              {
                key: "name",
                header: "Map",
                width: proportional(2),
                renderCell: (row) => (
                  <RouterTextLink params={{ mapId: row.mapId }} to="/maps/$mapId">
                    {row.name}
                  </RouterTextLink>
                ),
              },
              {
                key: "hiddenAt",
                header: "Catalog",
                renderCell: (row) =>
                  row.hiddenAt === null ? (
                    <Token color="green" label="Listed" size="sm" />
                  ) : (
                    <Token color="orange" label="Hidden" size="sm" />
                  ),
              },
              {
                key: "act",
                header: "",
                renderCell: (row) => (
                  <MapVisibilityKey hiddenAt={row.hiddenAt} mapId={row.mapId} size="sm" />
                ),
              },
            ]}
            data={asRows(detail.maps)}
            density="compact"
            idKey="mapId"
          />
        )}
      </SheetBody>
    </Sheet>
  );
}

function PlayerLobbies({ detail }: { detail: ModerationPlayerDetail }) {
  return (
    <Sheet aria-labelledby="moderation-lobbies">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-lobbies" level={3}>
          Open lobbies
        </Heading>
      </SheetHead>
      <SheetBody>
        {detail.lobbies.length === 0 ? (
          <Text type="supporting">No open lobbies.</Text>
        ) : (
          <Table
            columns={[
              {
                key: "name",
                header: "Lobby",
                width: proportional(2),
                renderCell: (row) => (
                  <RouterTextLink params={{ matchId: row.matchId }} to="/matches/$matchId">
                    {row.name}
                  </RouterTextLink>
                ),
              },
              {
                key: "isPrivate",
                header: "Listed",
                renderCell: (row) => (row.isPrivate ? "Private" : "Public"),
              },
              { key: "createdAt", header: "Opened", renderCell: (row) => formatDay(row.createdAt) },
              {
                key: "act",
                header: "",
                renderCell: (row) => <CloseLobbyKey matchId={row.matchId} size="sm" />,
              },
            ]}
            data={asRows(detail.lobbies)}
            density="compact"
            idKey="matchId"
          />
        )}
      </SheetBody>
    </Sheet>
  );
}

function PlayerLog({ userId }: { userId: string }) {
  const logQuery = useQuery(moderationLogQueryOptions({ subjectType: "user", subjectId: userId }));
  return (
    <LogSheet
      emptyText="Nothing on record for this player."
      entries={logQuery.data?.actions}
      isFailed={logQuery.isError}
      title="Record"
    />
  );
}

function RecentLog() {
  const logQuery = useQuery(moderationLogQueryOptions({ limit: RECENT_LOG_LIMIT }));
  return (
    <LogSheet
      emptyText="Nothing on record yet."
      entries={logQuery.data?.actions}
      isFailed={logQuery.isError}
      isSubjectShown
      title="Recent acts"
    />
  );
}

function LogSheet({
  emptyText,
  entries,
  isFailed,
  isSubjectShown = false,
  title,
}: {
  emptyText: string;
  entries: ModerationLogEntry[] | undefined;
  isFailed: boolean;
  isSubjectShown?: boolean;
  title: string;
}) {
  return (
    <Sheet aria-labelledby="moderation-log">
      <SheetHead>
        <Heading accessibilityLevel={2} id="moderation-log" level={3}>
          {title}
        </Heading>
      </SheetHead>
      <SheetBody>
        {isFailed ? (
          <ProblemBanner title="The log failed to load" />
        ) : entries === undefined ? (
          <Skeleton height={96} />
        ) : entries.length === 0 ? (
          <Text type="supporting">{emptyText}</Text>
        ) : (
          <Table
            columns={[
              { key: "createdAt", header: "When", renderCell: (row) => formatWhen(row.createdAt) },
              { key: "action", header: "Act", renderCell: (row) => ACTION_LABELS[row.action] },
              ...(isSubjectShown
                ? [
                    {
                      key: "subjectId",
                      header: "Subject",
                      renderCell: (row: ModerationLogEntry) => <Subject entry={row} />,
                    },
                  ]
                : []),
              { key: "actorName", header: "By" },
              {
                key: "reason",
                header: "Reason",
                width: proportional(2),
                renderCell: (row) => <ActDetail entry={row} />,
              },
            ]}
            data={asRows(entries)}
            density="compact"
            idKey="id"
            verticalAlign="top"
          />
        )}
      </SheetBody>
    </Sheet>
  );
}

/** Where a logged act points, as a link a moderator can follow. */
function Subject({ entry }: { entry: ModerationLogEntry }) {
  switch (entry.subjectType) {
    case "user":
      return (
        <RouterTextLink search={{ player: entry.subjectId }} to="/moderation">
          Player
        </RouterTextLink>
      );
    case "map":
      return (
        <RouterTextLink params={{ mapId: entry.subjectId }} to="/maps/$mapId">
          Map
        </RouterTextLink>
      );
    case "match":
      return (
        <RouterTextLink params={{ matchId: entry.subjectId }} to="/matches/$matchId">
          Match
        </RouterTextLink>
      );
    case "map_revision":
      return <>Map revision</>;
  }
}

/** The reason, and for a ban or a role the part of the change worth reading. */
function ActDetail({ entry }: { entry: ModerationLogEntry }) {
  const details = entry.details ?? {};
  const extra =
    entry.action === "user.ban"
      ? [
          typeof details.publicReason === "string" ? `Public: ${details.publicReason}` : null,
          typeof details.expiresInSeconds === "number"
            ? `${Math.round(details.expiresInSeconds / 86_400)} days`
            : "Permanent",
        ]
      : entry.action === "user.set-role" && typeof details.role === "string"
        ? [`To ${ROLE_LABELS[details.role as RoleName] ?? details.role}`]
        : [];
  return (
    <VStack gap={1}>
      <Text>{entry.reason}</Text>
      {extra.filter((part) => part !== null).length > 0 ? (
        <Text type="supporting">{extra.filter((part) => part !== null).join(" · ")}</Text>
      ) : null}
    </VStack>
  );
}

function RoleToken({ role }: { role: string }) {
  const names = role.split(",").map((name) => name.trim());
  const top = (["admin", "moderator"] as const).find((name) => names.includes(name));
  if (top) return <Token color="purple" label={ROLE_LABELS[top]} size="sm" />;
  return <Token label={ROLE_LABELS.user} size="sm" />;
}

function StandingToken({ banned }: { banned: boolean }) {
  return banned ? (
    <Token color="red" label="Banned" size="sm" />
  ) : (
    <Token color="green" label="In good standing" size="sm" />
  );
}

/** Times in UTC, so the server's first paint and the browser agree. */
function formatWhen(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function formatDay(iso: string): string {
  return iso.slice(0, 10);
}

/** The table wants rows it can index by name; these are plain records. */
function asRows<T extends object>(items: readonly T[]): (T & Record<string, unknown>)[] {
  return items as (T & Record<string, unknown>)[];
}
