import { useId, useState, type ReactNode } from "react";
import { coHomeFaction } from "#/co_home.ts";
import type { CoRosterEntry } from "#/co_roster.ts";
import { coTierBands, type CoTierList } from "#/co_tiers.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { CoBrief, coBriefIds } from "#/play/CoBrief.tsx";
import { IconCheck, IconClose } from "#/ui/icons.tsx";
import { css } from "#styled/css";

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
        data-army={factionCode}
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
        className={css(
          styles.co,
          isLocked && styles.coLocked,
          isBanned && styles.coBanned,
          isChosen && factionCode !== null && { backgroundColor: "army.accent", color: "army.on" },
        )}
      >
        <span className={css(styles.tile)}>
          <CoFace
            coKey={co.key}
            factionCode={isBanned ? null : isChosen ? factionCode : coHomeFaction(co.key)}
            isDecorative
            size="md"
            css={css.raw(isBanned && styles.faceBanned)}
          />
          {isInherited ? (
            <span
              aria-hidden="true"
              className={css(
                { display: "flex", flexDirection: "column" },
                styles.corner,
                styles.all,
              )}
            >
              All
            </span>
          ) : isBanned || isChosen ? (
            <span
              aria-hidden="true"
              className={css({ display: "flex", flexDirection: "column" }, styles.corner)}
            >
              {isBanned ? <IconClose size={12} /> : <IconCheck size={12} />}
            </span>
          ) : partial ? (
            <span aria-hidden="true" className={css(styles.partial)}>
              {partial.mark}
            </span>
          ) : null}
          {tier !== null ? (
            <span aria-hidden="true" className={css(styles.tierChip)}>
              {tier}
            </span>
          ) : null}
        </span>
        <span className={css(isBanned && styles.nameBanned)}>{co.displayName}</span>
      </button>
    );
  }

  return (
    <div
      className={css(
        { display: "flex", flexDirection: "column", gap: "0" },
        !isPicking && styles.beside,
      )}
    >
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
      <div
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) lookAway();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") lookAway();
        }}
        className={css(styles.faces)}
      >
        {bands.map(({ cos, tier }) => {
          const own = cos.map((co) => co.awbwId).filter((coId) => !inherited?.has(coId));
          const isTierBanned = own.every((coId) => bannedCoIds.has(coId));
          const word = isTierBanned ? "Allow all" : "Ban all";
          return (
            <div aria-label={`Tier ${tier}`} key={tier} role="group" className={css(styles.tier)}>
              {props.mode === "ban" ? (
                <button
                  aria-label={`${word}, tier ${tier}`}
                  disabled={isDisabled || own.length === 0}
                  onClick={() => props.onSetTierBanned(own, !isTierBanned)}
                  type="button"
                  className={css(styles.tierKey)}
                >
                  <b className={css(styles.tierNumber)}>{tier}</b>
                  {word}
                </button>
              ) : (
                <span
                  aria-hidden="true"
                  className={css({ display: "flex" }, styles.tierNumber, styles.tierHead)}
                >
                  {tier}
                </span>
              )}
              <div className={css(styles.cos)}>
                {cos.map((co, index) => face(co, isPicking && index === 0 ? tier : null))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const styles = {
  beside: css.raw({
    display: { base: "flex", _wideSheet: "grid" },
    gridTemplateColumns: "300px minmax(0, 1fr)",
  }),
  faces: css.raw({
    flexDirection: "column",
    gap: "0",
    display: { base: "block", _phone: "grid" },
    // One run on a phone, where a chip (or the ban key) says where a tier starts.
    gridTemplateColumns: "repeat(auto-fill, minmax(64px, 1fr))",
    paddingBlock: { base: "1.5", _phone: "0" },
  }),
  tier: css.raw({
    flexDirection: "column",
    display: { base: "grid", _phone: "contents" },
    gridTemplateColumns: "72px minmax(0, 1fr)",
  }),
  cos: css.raw({
    flexDirection: "column",
    display: { base: "grid", _phone: "contents" },
    gridTemplateColumns: "repeat(8, minmax(0, 1fr))",
  }),
  tierNumber: css.raw({
    fontSize: "24",
    fontStretch: "75%",
    fontWeight: "800",
    lineHeight: "26px",
  }),
  tierHead: css.raw({
    display: { base: "grid", _phone: "none" },
    placeItems: "center",
    blockSize: "76px",
  }),
  tierKey: css.raw({
    display: "grid",
    alignContent: "center",
    justifyItems: "center",
    justifySelf: "center",
    inlineSize: "60px",
    blockSize: "64px",
    marginBlockStart: { base: "1.5", _phone: "[3px]" },
    padding: "0",
    borderStyle: "none",
    backgroundColor: { base: "transparent", _hover: "ink.700", _active: "ink.700" },
    boxShadow: {
      base: "inset 0 0 0 2px {colors.rule.strong}",
      _hover: "inset 0 0 0 2px {colors.text}",
      _focusVisible: "inset 0 0 0 2px {colors.text}",
    },
    color: { base: "text", _disabled: "text.tertiary" },
    cursor: { base: "pointer", _disabled: "default" },
    fontSize: "12",
    fontWeight: "750",
    lineHeight: "16px",
    outline: "none",
    whiteSpace: "nowrap",
  }),
  co: css.raw({
    display: "grid",
    justifyItems: "center",
    alignContent: "start",
    minInlineSize: "0",
    blockSize: { base: "92px", _phone: "82px" },
    paddingBlock: { base: "[6px 0]", _phone: "[3px 0]" },
    paddingInline: "0",
    borderStyle: "none",
    backgroundColor: "transparent",
    boxShadow: {
      base: "none",
      _hover: "inset 0 0 0 2px {colors.text}",
      _focusVisible: "inset 0 0 0 2px {colors.text}",
    },
    color: "text",
    cursor: "pointer",
    fontSize: { base: "13", _phone: "12" },
    fontWeight: "650",
    lineHeight: { base: "18px", _phone: "14px" },
    outline: "none",
    // Clear of the briefing above and a phone's task dock below when focus scrolls here.
    scrollMarginBlockStart: { base: "250px", _phone: "310px" },
    scrollMarginBlockEnd: { base: "0", _phone: "130px" },
  }),
  coLocked: css.raw({ cursor: "default" }),
  coBanned: css.raw({ color: "text.tertiary" }),
  tile: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "block",
    blockSize: "64px",
  }),
  faceBanned: css.raw({ filter: "grayscale(1) brightness(0.55)" }),
  nameBanned: css.raw({ textDecoration: "line-through" }),
  corner: css.raw({
    position: "absolute",
    insetBlockStart: "0",
    insetInlineEnd: "0",
    display: "grid",
    placeItems: "center",
    minInlineSize: "20px",
    blockSize: "20px",
    backgroundColor: "ink.950",
    color: "text",
  }),
  all: css.raw({ paddingInline: "1", fontSize: "12", fontWeight: "750" }),
  partial: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlockStart: "0",
    insetInlineEnd: "0",
  }),
  tierChip: css.raw({
    flexDirection: "column",
    position: "absolute",
    insetBlockEnd: "0",
    insetInlineStart: "0",
    display: { base: "none", _phone: "grid" },
    placeItems: "center",
    inlineSize: "16px",
    blockSize: "20px",
    backgroundColor: "ink.950",
    color: "text",
    fontSize: "14",
    fontStretch: "75%",
    fontWeight: "800",
  }),
};
