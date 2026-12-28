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

import { Checkbox } from "#/ui/Checkbox.tsx";
import { RadioList } from "#/ui/RadioList.tsx";
import { TextArea } from "#/ui/TextArea.tsx";
import { TextInput } from "#/ui/TextInput.tsx";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { mapKeys } from "#/maps/maps.keys.ts";
import { setMapHiddenFn } from "#/maps/maps.functions.ts";
import { closeLobbyFn } from "#/matches/matches.functions.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { banUserFn } from "#/moderation/moderation.functions.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { count, NO_WAVE, runBanWave, type BanOutcome } from "#/moderation/ban_wave.ts";
import { actRefusal, type ActRefusal } from "#/moderation/moderation_failure.ts";
import {
  MODERATION_PLAYER_CONTENT_LIMIT,
  MODERATION_REASON_MAX_LENGTH,
  MODERATION_REASON_MIN_LENGTH,
  type ModerationPlayer,
  type ModerationPlayerLobby,
  type ModerationPlayerMap,
} from "#/moderation/schemas.ts";
import { formatWhen } from "#/moderation/when.ts";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { IconWarn } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";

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
  const [refusal, setRefusal] = useState<ActRefusal | null>(null);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  // Held here, not on the confirm key: Back unmounts that key, and a fresh
  // one would send a second ban while the first is still out.
  const [isBanning, setIsBanning] = useState(false);
  const isBanningRef = useRef(false);

  const lengthRef = useRef<HTMLDivElement>(null);
  const publicReasonRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const visibleMaps = maps.filter((map) => map.hiddenAt === null);
  const hasWave = lobbies.length > 0 || visibleMaps.length > 0;
  const chosen = BAN_LENGTHS.find((option) => option.value === length) ?? BAN_LENGTHS[1];

  // Each step lands focus on its safe key, or on what it asks for first.
  useEffect(() => {
    if (!isOpen) return;
    const frame = requestAnimationFrame(() => {
      if (refusal) (reloadRef.current ?? closeRef.current)?.focus();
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
    // The review says when the ban ends, so it counts from now.
    setOpenedAt(Date.now());
    setStep("review");
  }

  function setOpen(next: boolean): void {
    // The sheet stays up while a ban is out, so its answer has somewhere to land.
    if (!next && isBanningRef.current) return;
    setIsOpen(next);
  }

  async function handleBan(): Promise<void> {
    if (isBanningRef.current) return;
    isBanningRef.current = true;
    setIsBanning(true);
    try {
      await ban();
    } finally {
      isBanningRef.current = false;
      setIsBanning(false);
    }
  }

  async function ban(): Promise<void> {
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
      const refused = actRefusal(error, { act: "the ban", subject: "account" });
      setRefusal(
        isWave && refused.outcome === "unknown"
          ? {
              ...refused,
              description: `${refused.description} Their lobbies and maps were left alone.`,
            }
          : refused,
      );
      return;
    }

    const outcome: BanOutcome = {
      ...(isWave
        ? await runBanWave({
            close: (lobby) =>
              closeLobbyFn({ data: { matchId: lobby.matchId, reason: trimmedReason } }),
            hide: (map) =>
              setMapHiddenFn({ data: { mapId: map.mapId, hidden: true, reason: trimmedReason } }),
            lobbies,
            maps: visibleMaps,
          })
        : NO_WAVE),
      publicReason: trimmedPublic,
    };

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
  // The panel reads only a player's newest lobbies and maps, so past that
  // many the box says it covers those and no more.
  const isLobbiesCapped = lobbies.length >= MODERATION_PLAYER_CONTENT_LIMIT;
  const isMapsCapped = maps.length >= MODERATION_PLAYER_CONTENT_LIMIT;
  const waveLabel = [
    lobbies.length > 0
      ? `close their ${isLobbiesCapped ? "newest " : ""}${count(lobbies.length, "open lobby", "open lobbies")}`
      : null,
    visibleMaps.length > 0
      ? isMapsCapped
        ? `hide ${count(visibleMaps.length, "map", "maps")} of their newest ${MODERATION_PLAYER_CONTENT_LIMIT}`
        : `hide their ${count(visibleMaps.length, "map", "maps")}`
      : null,
  ]
    .filter((part) => part !== null)
    .join(" and ");

  return (
    <>
      <Button aria-label={`Ban ${player.name}`} label="Ban…" onClick={open} variant="secondary" />
      <ModalSheet
        footer={
          refusal ? (
            <>
              <Button
                label="Close"
                onClick={() => setIsOpen(false)}
                ref={closeRef}
                variant="secondary"
              />
              {refusal.needsReload ? (
                <Button
                  label="Reload player"
                  onClick={() => {
                    setIsOpen(false);
                    onReload();
                  }}
                  ref={reloadRef}
                  variant="secondary"
                />
              ) : null}
            </>
          ) : step === "form" ? (
            <>
              <Button label="Cancel" onClick={() => setIsOpen(false)} variant="secondary" />
              <Button label="Review ban" onClick={handleReview} variant="secondary" />
            </>
          ) : (
            <>
              <Button
                isDisabled={isBanning}
                label="Back"
                onClick={() => setStep("form")}
                ref={backRef}
                variant="secondary"
              />
              <Button
                clickAction={handleBan}
                isLoading={isBanning}
                label={chosen.seconds === undefined ? "Ban permanently" : `Ban for ${chosen.label}`}
                variant="destructive"
              />
            </>
          )
        }
        isOpen={isOpen}
        onOpenChange={setOpen}
        purpose="form"
        title={
          step === "review" && !refusal
            ? chosen.seconds === undefined
              ? `Ban ${player.name} permanently?`
              : `Ban ${player.name} for ${chosen.label}?`
            : `Ban ${player.name}`
        }
        width={520}
      >
        <div className={css({ display: "flex", flexDirection: "column", gap: "4", padding: "5" })}>
          {refusal ? (
            <Banner description={refusal.description} icon={<IconWarn />} title={refusal.title} />
          ) : step === "form" ? (
            <>
              <RadioList
                label="How long"
                onChange={setLength}
                options={BAN_LENGTHS.map((option) => {
                  const ends = endsAt(option.seconds);
                  return {
                    value: option.value,
                    label: option.label,
                    description: ends
                      ? `Ends ${formatWhen(ends)}`
                      : "No end. Lasts until someone unbans them.",
                  };
                })}
                ref={lengthRef}
                value={length}
              />
              <TextInput
                description="Saved with the ban as what they're told. Sign-in doesn't show it yet."
                isRequired
                label="What they're told"
                onChange={(value) => {
                  setFieldErrors((errors) => ({ ...errors, publicReason: undefined }));
                  setPublicReason(value.slice(0, PUBLIC_REASON_MAX_LENGTH));
                }}
                ref={publicReasonRef}
                error={fieldErrors.publicReason}
                value={publicReason}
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
                error={fieldErrors.reason}
                value={reason}
              />
            </>
          ) : (
            <>
              <p className={css({ textStyle: "body", color: "text" })}>
                {until
                  ? `${player.name} won't be able to sign in or play until ${formatWhen(until)}.`
                  : `${player.name} won't be able to sign in or play until someone unbans them.`}
              </p>
              <dl className={css(styles.summary)}>
                <dt className={css(styles.term)}>They're told</dt>
                <dd className={css(styles.value)}>{publicReason.trim()}</dd>
                <dt className={css(styles.term)}>Your reason</dt>
                <dd className={css(styles.value)}>{reason.trim()}</dd>
              </dl>
              {hasWave ? (
                <Stack gap="2">
                  <Checkbox label={`Also ${waveLabel}`} onChange={setIsWave} value={isWave} />
                  <section
                    aria-label="What the box takes down"
                    tabIndex={0}
                    className={css(styles.wave, !isWave && styles.waveOff)}
                  >
                    <ul className={css(styles.waveList)}>
                      {lobbies.map((lobby) => (
                        <li key={lobby.matchId}>
                          Close lobby <b className={css(styles.userText)}>{lobby.name}</b>
                        </li>
                      ))}
                      {visibleMaps.map((map) => (
                        <li key={map.mapId}>
                          Hide map <b className={css(styles.userText)}>{map.name}</b>
                        </li>
                      ))}
                    </ul>
                  </section>
                  <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
                    Each is logged with your reason. A closed lobby can't be reopened; a hidden map
                    can be put back.
                    {isLobbiesCapped || isMapsCapped
                      ? " Only their newest are listed; take down any older ones from their own pages."
                      : null}
                  </span>
                </Stack>
              ) : null}
              <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
                You or another moderator can unban them later.
              </span>
            </>
          )}
        </div>
      </ModalSheet>
    </>
  );
}

const styles = {
  summary: css.raw({
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    columnGap: "4",
    rowGap: "1.5",
    margin: "0",
  }),
  term: css.raw({ color: "text.secondary", fontSize: "13.5", fontWeight: "600" }),
  value: css.raw({ margin: "0", overflowWrap: "anywhere" }),
  wave: css.raw({ maxBlockSize: "168px", overflowY: "auto", paddingInlineStart: "7" }),
  waveOff: css.raw({ color: "text.secondary" }),
  waveList: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "1",
    margin: "0",
    padding: "0",
    listStyle: "none",
  }),
  userText: css.raw({ fontWeight: "600", overflowWrap: "anywhere" }),
};
