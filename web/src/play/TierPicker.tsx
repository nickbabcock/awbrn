import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useId, useState, type ReactNode } from "react";
import { coHomeFaction } from "#/co_home.ts";
import type { CoRosterEntry } from "#/co_roster.ts";
import { coTierBands, type CoTierList } from "#/co_tiers.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { CoBrief, coBriefIds } from "#/play/CoBrief.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconCheck, IconClose } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

type TierPickerProps = {
  bannedCoIds: ReadonlySet<number>;
  tierList: CoTierList;
  isDisabled?: boolean;
} & (
  | {
      /** Pressing a face makes that CO the seat's. */
      mode: "pick";
      chosenCoId: number | null;
      /** The seat's army, whose color marks the pick. */
      factionCode: string | null;
      onPick: (coId: number) => void;
    }
  | {
      /** Pressing a face bans that CO, or gives it back; a tier's key does so for the tier. */
      mode: "ban";
      onToggleBan: (coId: number) => void;
      onSetTierBanned: (coIds: number[], isBanned: boolean) => void;
      /**
       * Bans a seat inherits from All: drawn banned and locked, since a press
       * here could only move them between lists.
       */
      inheritedCoIds?: ReadonlySet<number>;
      /**
       * A corner mark on a face some of the chosen seats ban, and who those
       * seats are in words (`Team A`, `seat 2`), for the key's name.
       */
      partialMarks?: ReadonlyMap<number, { label: string; mark: ReactNode }>;
    }
);

/** The commanders in rows by strength, under what the one being looked at does. */
export function TierPicker(props: TierPickerProps) {
  const { bannedCoIds, isDisabled = false } = props;
  const bands = coTierBands(props.tierList);
  const briefId = useId();
  const [lookedAt, setLookedAt] = useState<number | null>(null);
  const isPicking = props.mode === "pick";
  const chosenCoId = isPicking ? props.chosenCoId : null;
  const factionCode = isPicking ? props.factionCode : null;
  const inherited = isPicking ? undefined : props.inheritedCoIds;
  const shownCoId = lookedAt ?? (isPicking ? chosenCoId : (bands[0]?.cos[0]?.awbwId ?? null));
  // Bans have no pick to go back to, so the last one looked at stays.
  const lookAway = () => {
    if (isPicking) setLookedAt(null);
  };

  function face(co: CoRosterEntry, tier: number | null) {
    const coId = co.awbwId;
    const isInherited = inherited?.has(coId) ?? false;
    const isBanned = isInherited || bannedCoIds.has(coId);
    const isChosen = coId === chosenCoId;
    const isLocked = isDisabled || isInherited || (isPicking && isBanned);
    const partial = isPicking || isBanned ? undefined : props.partialMarks?.get(coId);
    const state = isInherited
      ? ", banned for every seat"
      : isBanned
        ? ", banned"
        : partial
          ? `, banned for ${partial.label}`
          : "";
    return (
      // Marked rather than disabled, so a commander that cannot be pressed can still be read.
      <button
        aria-describedby={coBriefIds(briefId, co.key)}
        aria-disabled={isLocked ? true : undefined}
        aria-label={`${co.displayName}${state}`}
        aria-pressed={isPicking ? isChosen : isBanned}
        key={co.key}
        onClick={() => {
          setLookedAt(isPicking && !isLocked ? null : coId);
          if (isLocked) return;
          if (props.mode === "pick") props.onPick(coId);
          else props.onToggleBan(coId);
        }}
        // Only a keyboard's focus: a tap focuses even when it misses the click.
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setLookedAt(coId);
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setLookedAt(coId);
        }}
        type="button"
        {...stylex.props(
          styles.co,
          isLocked && styles.coLocked,
          isBanned && styles.coBanned,
          isChosen &&
            factionCode !== null &&
            styles.chosen(
              factionColorVar(factionCode, "accent"),
              factionColorVar(factionCode, "on"),
            ),
        )}
      >
        <Stack as="span" xstyle={styles.tile}>
          <CoFace
            coKey={co.key}
            factionCode={isBanned ? null : isChosen ? factionCode : coHomeFaction(co.key)}
            isDecorative
            size="md"
            xstyle={isBanned && styles.faceBanned}
          />
          {isInherited ? (
            <Stack aria-hidden="true" as="span" xstyle={[styles.corner, styles.all]}>
              All
            </Stack>
          ) : isBanned || isChosen ? (
            <Stack aria-hidden="true" as="span" xstyle={styles.corner}>
              <Icon color="inherit" icon={isBanned ? IconClose : IconCheck} size="xsm" />
            </Stack>
          ) : partial ? (
            <Stack aria-hidden="true" as="span" xstyle={styles.partial}>
              {partial.mark}
            </Stack>
          ) : null}
          {tier !== null ? (
            <Stack aria-hidden="true" as="span" xstyle={styles.tierChip}>
              {tier}
            </Stack>
          ) : null}
        </Stack>
        <span {...stylex.props(isBanned && styles.nameBanned)}>{co.displayName}</span>
      </button>
    );
  }

  return (
    <VStack gap={0} xstyle={!isPicking && styles.beside}>
      <CoBrief
        coId={shownCoId}
        factionCode={factionCode}
        id={briefId}
        isBanned={
          shownCoId !== null && (bannedCoIds.has(shownCoId) || (inherited?.has(shownCoId) ?? false))
        }
        isInSheet={!isPicking}
        isMarked={shownCoId !== null && shownCoId === chosenCoId}
      />
      <VStack
        gap={0}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) lookAway();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") lookAway();
        }}
        xstyle={styles.faces}
      >
        {bands.map(({ cos, tier }) => {
          const own = cos.map((co) => co.awbwId).filter((coId) => !inherited?.has(coId));
          const isTierBanned = own.every((coId) => bannedCoIds.has(coId));
          const word = isTierBanned ? "Allow all" : "Ban all";
          return (
            <Stack aria-label={`Tier ${tier}`} key={tier} role="group" xstyle={styles.tier}>
              {props.mode === "ban" ? (
                <button
                  aria-label={`${word}, tier ${tier}`}
                  disabled={isDisabled || own.length === 0}
                  onClick={() => props.onSetTierBanned(own, !isTierBanned)}
                  type="button"
                  {...stylex.props(styles.tierKey)}
                >
                  <b {...stylex.props(styles.tierNumber)}>{tier}</b>
                  {word}
                </button>
              ) : (
                <HStack aria-hidden="true" as="span" xstyle={[styles.tierNumber, styles.tierHead]}>
                  {tier}
                </HStack>
              )}
              <Stack xstyle={styles.cos}>
                {cos.map((co, index) => face(co, isPicking && index === 0 ? tier : null))}
              </Stack>
            </Stack>
          );
        })}
      </VStack>
    </VStack>
  );
}

const outline = `inset 0 0 0 2px ${awbrnVars.textOnInkStrong}`;

const styles = stylex.create({
  beside: {
    display: { default: "flex", [pageLayout.wideSheetMedia]: "grid" },
    gridTemplateColumns: "300px minmax(0, 1fr)",
  },
  faces: {
    display: { default: "block", [pageLayout.phoneMedia]: "grid" },
    // One run on a phone, where a chip (or the ban key) says where a tier starts.
    gridTemplateColumns: "repeat(auto-fill, minmax(64px, 1fr))",
    paddingBlock: { default: "6px", [pageLayout.phoneMedia]: 0 },
  },
  tier: {
    display: { default: "grid", [pageLayout.phoneMedia]: "contents" },
    gridTemplateColumns: "72px minmax(0, 1fr)",
  },
  cos: {
    display: { default: "grid", [pageLayout.phoneMedia]: "contents" },
    gridTemplateColumns: "repeat(8, minmax(0, 1fr))",
  },
  tierNumber: {
    fontSize: "24px",
    fontStretch: "75%",
    fontWeight: 800,
    lineHeight: "26px",
  },
  tierHead: {
    display: { default: "grid", [pageLayout.phoneMedia]: "none" },
    placeItems: "center",
    blockSize: "76px",
  },
  tierKey: {
    display: "grid",
    alignContent: "center",
    justifyItems: "center",
    justifySelf: "center",
    inlineSize: "60px",
    blockSize: "64px",
    marginBlockStart: { default: "6px", [pageLayout.phoneMedia]: "3px" },
    padding: 0,
    borderStyle: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.ink700 },
      ":active": awbrnVars.ink700,
    },
    boxShadow: {
      default: `inset 0 0 0 2px ${awbrnVars.ruleStrong}`,
      ":hover": { default: null, [pageLayout.hoverMedia]: outline },
      ":focus-visible": outline,
    },
    color: { default: awbrnVars.textOnInkStrong, ":disabled": awbrnVars.textTertiary },
    cursor: { default: "pointer", ":disabled": "default" },
    fontFamily: awbrnVars.fontUi,
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: "16px",
    outline: "none",
    whiteSpace: "nowrap",
  },
  co: {
    display: "grid",
    justifyItems: "center",
    alignContent: "start",
    minInlineSize: 0,
    blockSize: { default: "92px", [pageLayout.phoneMedia]: "82px" },
    paddingBlock: { default: "6px 0", [pageLayout.phoneMedia]: "3px 0" },
    paddingInline: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    boxShadow: {
      default: "none",
      ":hover": { default: null, [pageLayout.hoverMedia]: outline },
      ":focus-visible": outline,
    },
    color: awbrnVars.textOnInkStrong,
    cursor: "pointer",
    fontFamily: awbrnVars.fontUi,
    fontSize: { default: awbrnVars.text13, [pageLayout.phoneMedia]: awbrnVars.text12 },
    fontWeight: 650,
    lineHeight: { default: "18px", [pageLayout.phoneMedia]: "14px" },
    outline: "none",
    // Clear of the briefing above and a phone's task dock below when focus scrolls here.
    scrollMarginBlockStart: { default: "250px", [pageLayout.phoneMedia]: "310px" },
    scrollMarginBlockEnd: { default: 0, [pageLayout.phoneMedia]: "130px" },
  },
  coLocked: {
    cursor: "default",
  },
  coBanned: {
    color: awbrnVars.textTertiary,
  },
  chosen: (color: string, on: string) => ({
    backgroundColor: color,
    color: on,
  }),
  tile: {
    position: "relative",
    display: "block",
    blockSize: "64px",
  },
  faceBanned: {
    filter: "grayscale(1) brightness(0.55)",
  },
  nameBanned: {
    textDecoration: "line-through",
  },
  corner: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineEnd: 0,
    display: "grid",
    placeItems: "center",
    minInlineSize: "20px",
    blockSize: "20px",
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInkStrong,
  },
  all: {
    paddingInline: "4px",
    fontSize: awbrnVars.text12,
    fontWeight: 750,
  },
  partial: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineEnd: 0,
  },
  tierChip: {
    position: "absolute",
    insetBlockEnd: 0,
    insetInlineStart: 0,
    display: { default: "none", [pageLayout.phoneMedia]: "grid" },
    placeItems: "center",
    inlineSize: "16px",
    blockSize: "20px",
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInkStrong,
    fontSize: awbrnVars.text14,
    fontStretch: "75%",
    fontWeight: 800,
  },
});
