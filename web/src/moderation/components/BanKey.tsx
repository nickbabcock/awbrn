/**
 * Ban a player: a key that opens a sheet with the ban's form, then a review
 * of it, then the ban.
 *
 * The review can also take down what the player has up: their open lobbies
 * and the maps still in the catalog. That runs here, after the ban has gone
 * through, one act at a time through the same server functions the lobby and
 * map keys call, so each is checked and logged on its own with the ban's
 * reason. The ban itself is written by the auth plugin, outside any batch of
 * ours, so the server could not make the two one transaction either.
 */

import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Icon } from "@astryxdesign/core/Icon";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { mapKeys } from "#/maps/maps.keys.ts";
import { setMapHiddenFn } from "#/maps/maps.functions.ts";
import { closeLobbyFn } from "#/matches/matches.functions.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { banUserFn } from "#/moderation/moderation.functions.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { failureStatus } from "#/moderation/moderation_failure.ts";
import {
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
  type ModerationPlayer,
  type ModerationPlayerLobby,
  type ModerationPlayerMap,
} from "#/moderation/schemas.ts";
import { formatWhen } from "#/moderation/when.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconWarn } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";

/** The ban lengths a moderator picks from, in seconds. Permanent has none. */
export const BAN_LENGTHS = [
  { value: "1d", label: "1 day", seconds: 86_400 },
  { value: "7d", label: "7 days", seconds: 7 * 86_400 },
  { value: "30d", label: "30 days", seconds: 30 * 86_400 },
  { value: "permanent", label: "Permanent", seconds: undefined },
] as const;

type BanLength = (typeof BAN_LENGTHS)[number]["value"];

/** The bounds `banUserFn` holds the public reason to. */
const PUBLIC_REASON_MIN_LENGTH = 3;
const PUBLIC_REASON_MAX_LENGTH = 200;

/** What a ban took down with it, counted for the banner that says so. */
export interface BanOutcome {
  closed: number;
  hidden: number;
  lobbiesLeft: number;
  mapsLeft: number;
  publicReason: string;
}

type Refusal = { kind: "stale"; title: string; description: string } | { kind: "failed" };

export function BanKey({
  lobbies,
  maps,
  onBanned,
  onReload,
  player,
}: {
  lobbies: readonly ModerationPlayerLobby[];
  /** Their maps; only those still in the catalog can be hidden with the ban. */
  maps: readonly ModerationPlayerMap[];
  onBanned: (outcome: BanOutcome) => void;
  onReload: () => void;
  player: ModerationPlayer;
}) {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState<"form" | "review">("form");
  const [length, setLength] = useState<BanLength>("7d");
  const [publicReason, setPublicReason] = useState("");
  const [reason, setReason] = useState("");
  const [isWave, setIsWave] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ publicReason?: string; reason?: string }>({});
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [openedAt, setOpenedAt] = useState(() => Date.now());

  const lengthRef = useRef<HTMLDivElement>(null);
  const publicReasonRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);

  const visibleMaps = maps.filter((map) => map.hiddenAt === null);
  const hasWave = lobbies.length > 0 || visibleMaps.length > 0;
  const chosen = BAN_LENGTHS.find((option) => option.value === length) ?? BAN_LENGTHS[1];

  // Each step lands focus on its safe key, or on what it asks for first.
  useEffect(() => {
    if (!isOpen) return;
    const frame = requestAnimationFrame(() => {
      if (refusal?.kind === "stale") reloadRef.current?.focus();
      else if (step === "review") backRef.current?.focus();
      else lengthRef.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, step, refusal]);

  function open(): void {
    setStep("form");
    setLength("7d");
    setPublicReason("");
    setReason("");
    setIsWave(false);
    setFieldErrors({});
    setRefusal(null);
    setOpenedAt(Date.now());
    setIsOpen(true);
  }

  function handleReview(): void {
    const errors = {
      publicReason:
        publicReason.trim().length < PUBLIC_REASON_MIN_LENGTH
          ? "Say in a few words why they're banned"
          : undefined,
      reason:
        reason.trim().length < MODERATION_REASON_MIN_LENGTH
          ? "Give a reason for the log"
          : undefined,
    };
    setFieldErrors(errors);
    if (errors.publicReason) {
      publicReasonRef.current?.focus();
      return;
    }
    if (errors.reason) {
      reasonRef.current?.focus();
      return;
    }
    setStep("review");
  }

  async function handleBan(): Promise<void> {
    const trimmedReason = reason.trim();
    const trimmedPublic = publicReason.trim();
    setRefusal(null);
    try {
      await banUserFn({
        data: {
          userId: player.id,
          publicReason: trimmedPublic,
          reason: trimmedReason,
          expiresInSeconds: chosen.seconds,
        },
      });
    } catch (error) {
      const status = failureStatus(error);
      setRefusal(
        status === 403
          ? {
              kind: "stale",
              title: "You can't act on this account",
              description:
                "Their rank may have changed since you opened them. Nothing was changed.",
            }
          : status === 404 || status === 409
            ? {
                kind: "stale",
                title: "Their account changed a moment ago",
                description: "Someone else changed it first. Nothing was changed.",
              }
            : { kind: "failed" },
      );
      return;
    }

    const outcome: BanOutcome = {
      closed: 0,
      hidden: 0,
      lobbiesLeft: 0,
      mapsLeft: 0,
      publicReason: trimmedPublic,
    };
    if (isWave) {
      for (const lobby of lobbies) {
        try {
          await closeLobbyFn({ data: { matchId: lobby.matchId, reason: trimmedReason } });
          outcome.closed += 1;
        } catch {
          outcome.lobbiesLeft += 1;
        }
      }
      for (const map of visibleMaps) {
        try {
          await setMapHiddenFn({ data: { mapId: map.mapId, hidden: true, reason: trimmedReason } });
          outcome.hidden += 1;
        } catch {
          outcome.mapsLeft += 1;
        }
      }
    }

    await Promise.all([
      queryClient.invalidateQueries({ queryKey: moderationKeys.all }),
      isWave ? queryClient.invalidateQueries({ queryKey: matchKeys.all }) : null,
      isWave ? queryClient.invalidateQueries({ queryKey: mapKeys.all }) : null,
    ]);
    setIsOpen(false);
    onBanned(outcome);
  }

  const endsAt = (seconds: number | undefined) =>
    seconds === undefined ? null : new Date(openedAt + seconds * 1000).toISOString();
  const until = endsAt(chosen.seconds);
  const waveLabel = [
    lobbies.length > 0
      ? `close their ${count(lobbies.length, "open lobby", "open lobbies")}`
      : null,
    visibleMaps.length > 0 ? `hide their ${count(visibleMaps.length, "map", "maps")}` : null,
  ]
    .filter((part) => part !== null)
    .join(" and ");

  return (
    <>
      <Button aria-label={`Ban ${player.name}`} label="Ban…" onClick={open} variant="secondary" />
      <ModalSheet
        footer={
          refusal?.kind === "stale" ? (
            <>
              <Button label="Close" onClick={() => setIsOpen(false)} variant="secondary" />
              <Button
                label="Reload player"
                onClick={() => {
                  setIsOpen(false);
                  onReload();
                }}
                ref={reloadRef}
                variant="ink"
              />
            </>
          ) : step === "form" ? (
            <>
              <Button label="Cancel" onClick={() => setIsOpen(false)} variant="secondary" />
              <Button label="Review ban" onClick={handleReview} variant="ink" />
            </>
          ) : (
            <>
              <Button
                label="Back"
                onClick={() => setStep("form")}
                ref={backRef}
                variant="secondary"
              />
              <Button
                clickAction={handleBan}
                label={chosen.seconds === undefined ? "Ban permanently" : `Ban for ${chosen.label}`}
                variant="destructive"
              />
            </>
          )
        }
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        purpose="form"
        title={
          step === "review" && refusal?.kind !== "stale"
            ? chosen.seconds === undefined
              ? `Ban ${player.name} permanently?`
              : `Ban ${player.name} for ${chosen.label}?`
            : `Ban ${player.name}`
        }
        width={520}
      >
        <VStack gap={4} padding={5}>
          {refusal?.kind === "stale" ? (
            <ProblemBanner
              description={refusal.description}
              icon={<Icon icon={IconWarn} />}
              title={refusal.title}
            />
          ) : step === "form" ? (
            <>
              <RadioList
                label="How long"
                onChange={(value) => setLength(value as BanLength)}
                ref={lengthRef}
                value={length}
              >
                {BAN_LENGTHS.map((option) => {
                  const ends = endsAt(option.seconds);
                  return (
                    <RadioListItem
                      description={
                        ends
                          ? `Ends ${formatWhen(ends)}`
                          : "No end. Lasts until someone unbans them."
                      }
                      key={option.value}
                      label={option.label}
                      value={option.value}
                    />
                  );
                })}
              </RadioList>
              <TextInput
                description="Saved with the ban as what they're told. Sign-in doesn't show it yet."
                isRequired
                label="What they're told"
                onChange={(value) => {
                  setFieldErrors((errors) => ({ ...errors, publicReason: undefined }));
                  setPublicReason(value.slice(0, PUBLIC_REASON_MAX_LENGTH));
                }}
                ref={publicReasonRef}
                status={
                  fieldErrors.publicReason
                    ? { type: "error", message: fieldErrors.publicReason }
                    : undefined
                }
                value={publicReason}
                width="100%"
              />
              <TextArea
                description="For the moderation log. Only staff see it."
                isRequired
                label="Your reason"
                onChange={(value) => {
                  setFieldErrors((errors) => ({ ...errors, reason: undefined }));
                  setReason(value.slice(0, MODERATION_REASON_MAX_LENGTH));
                }}
                ref={reasonRef}
                rows={2}
                status={
                  fieldErrors.reason ? { type: "error", message: fieldErrors.reason } : undefined
                }
                value={reason}
              />
            </>
          ) : (
            <>
              <Text as="p" display="block">
                {until
                  ? `${player.name} won't be able to sign in or play until ${formatWhen(until)}.`
                  : `${player.name} won't be able to sign in or play until someone unbans them.`}
              </Text>
              <dl {...stylex.props(styles.summary)}>
                <dt {...stylex.props(styles.term)}>They're told</dt>
                <dd {...stylex.props(styles.value)}>{publicReason.trim()}</dd>
                <dt {...stylex.props(styles.term)}>Your reason</dt>
                <dd {...stylex.props(styles.value)}>{reason.trim()}</dd>
              </dl>
              {hasWave ? (
                <VStack gap={2}>
                  <CheckboxInput label={`Also ${waveLabel}`} onChange={setIsWave} value={isWave} />
                  <section
                    aria-label="What the box takes down"
                    tabIndex={0}
                    {...stylex.props(styles.wave, !isWave && styles.waveOff)}
                  >
                    <ul {...stylex.props(styles.waveList)}>
                      {lobbies.map((lobby) => (
                        <li key={lobby.matchId}>
                          Close lobby <b {...stylex.props(styles.userText)}>{lobby.name}</b>
                        </li>
                      ))}
                      {visibleMaps.map((map) => (
                        <li key={map.mapId}>
                          Hide map <b {...stylex.props(styles.userText)}>{map.name}</b>
                        </li>
                      ))}
                    </ul>
                  </section>
                  <Text type="supporting">
                    Each is logged with your reason. A closed lobby can't be reopened; a hidden map
                    can be put back.
                  </Text>
                </VStack>
              ) : null}
              {refusal?.kind === "failed" ? (
                <ProblemBanner
                  description="Nothing was changed. Ban again to retry."
                  icon={<Icon icon={IconWarn} />}
                  title="The ban didn't go through"
                />
              ) : null}
              <Text type="supporting">You or another moderator can unban them later.</Text>
            </>
          )}
        </VStack>
      </ModalSheet>
    </>
  );
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const styles = stylex.create({
  summary: {
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    columnGap: "16px",
    rowGap: "6px",
    margin: 0,
  },
  term: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13_5,
    fontWeight: 600,
  },
  value: {
    margin: 0,
    overflowWrap: "anywhere",
  },
  wave: {
    maxBlockSize: "168px",
    overflowY: "auto",
    paddingInlineStart: "28px",
    borderRadius: "6px",
  },
  waveOff: {
    color: colorVars["--color-text-secondary"],
  },
  waveList: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  userText: {
    fontWeight: 600,
    overflowWrap: "anywhere",
  },
});
