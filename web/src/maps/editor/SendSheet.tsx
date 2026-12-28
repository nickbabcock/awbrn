import { Kbd } from "#/ui/Kbd.tsx";
import type { ReactNode } from "react";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getFactionByCode } from "#/factions.ts";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import {
  SAVE_FAILURE_TITLES,
  tileList,
  type EditorProblem,
  type SaveFailure,
} from "#/maps/map_editor.ts";
import type { MapRank } from "#/maps/schemas.ts";
import { Button } from "#/ui/Button.tsx";
import { ButtonLink } from "#/ui/links.tsx";
import { Banner } from "#/ui/Banner.tsx";
import {
  IconAlert,
  IconBack,
  IconExternal,
  IconNext,
  IconRedo,
  IconRefresh,
  IconUndo,
  IconWarn,
} from "#/ui/icons.tsx";
import { css } from "#styled/css";
import { HStack, VisuallyHidden } from "#styled/jsx";

export function SendSheet({
  canRedo,
  canUndo,
  failure,
  focusedAt,
  isPristine,
  isSaving,
  latestHref,
  notice,
  onRedo,
  onRetry,
  onSave,
  onStep,
  onUndo,
  problems,
  saveKey,
  unranks,
}: {
  canRedo: boolean;
  canUndo: boolean;
  failure: SaveFailure | null;
  /** The focused problem's place in `problems`. */
  focusedAt: number;
  isPristine: boolean;
  isSaving: boolean;
  /** The map page, for a conflict's View latest. */
  latestHref: string | null;
  /** A failure the board reported, outside a save. */
  notice: string | null;
  onRedo: () => void;
  onRetry: () => void;
  onSave: () => void;
  onStep: (step: 1 | -1) => void;
  onUndo: () => void;
  problems: readonly EditorProblem[];
  saveKey: { label: string; isRed: boolean; isInert: boolean };
  /** The rank a save gives up, when it gives one up. */
  unranks: MapRank | null;
}) {
  const focused = problems[focusedAt] ?? null;

  return (
    <section aria-label="Save" className={css(styles.sheet)}>
      {notice ? <Banner icon={<IconAlert />} title={notice} /> : null}
      {failure ? (
        <Banner
          action={
            failure.kind === "changed" && latestHref ? (
              <ButtonLink
                href={latestHref}
                icon={<IconExternal />}
                label="View latest"
                rel="noopener"
                size="sm"
                target="_blank"
                variant="secondary"
              />
            ) : failure.kind === "busy" || failure.kind === "failed" ? (
              <Button
                icon={<IconRefresh />}
                label="Retry"
                onClick={onRetry}
                size="sm"
                variant="secondary"
              />
            ) : undefined
          }
          description={"reason" in failure ? failure.reason : undefined}
          icon={<IconAlert />}
          title={SAVE_FAILURE_TITLES[failure.kind]}
        />
      ) : null}
      {focused === null ? (
        isPristine ? null : (
          <VisuallyHidden>Playable</VisuallyHidden>
        )
      ) : (
        <div className={css(styles.problems)}>
          <div className={css(styles.verdict, styles.verdictWarn)}>
            <IconWarn size={16} />
            {problems.length} to fix
          </div>
          <HStack align="center" gap="1.5">
            <span className={css(styles.count)}>
              {focusedAt + 1} / {problems.length}
            </span>
            <Button
              icon={<IconBack />}
              isIconOnly
              label="Previous"
              onClick={() => onStep(-1)}
              size="sm"
              tooltip="Previous · Shift+N"
              variant="secondary"
              css={styles.stepKey}
            />
            <Button
              label="Next"
              onClick={() => onStep(1)}
              size="sm"
              tooltip="Next · N"
              variant="secondary"
              css={styles.stepKey}
            >
              <HStack align="center" gap="1.5" as="span">
                <IconNext size={16} />
                <Kbd keys="n" />
              </HStack>
            </Button>
          </HStack>
          <div className={css(styles.focused)}>
            <ProblemLine problem={focused} />
          </div>
        </div>
      )}
      {unranks !== null ? (
        <div className={css(styles.rankCue)}>
          <MapRankMedal rank={unranks} size="xs" />
          Unranked
        </div>
      ) : null}
      <div className={css(styles.keys)}>
        <Button
          icon={<IconUndo />}
          isDisabled={!canUndo}
          isIconOnly
          label="Undo"
          onClick={onUndo}
          tooltip="Undo · Ctrl+Z"
          variant="secondary"
          css={styles.historyKey}
        />
        <Button
          icon={<IconRedo />}
          isDisabled={!canRedo}
          isIconOnly
          label="Redo"
          onClick={onRedo}
          tooltip="Redo · Ctrl+Shift+Z or Ctrl+Y"
          variant="secondary"
          css={styles.historyKey}
        />
        <Button
          isDisabled={saveKey.isInert}
          isLoading={isSaving}
          label={saveKey.label}
          onClick={onSave}
          variant={saveKey.isRed ? "primary" : "secondary"}
          css={styles.saveKey}
        />
      </div>
    </section>
  );
}

function ProblemLine({ problem }: { problem: EditorProblem }): ReactNode {
  const tiles = (text: string) => <span className={css(styles.tiles)}>{text}</span>;
  const army = (faction: string) => (
    <>
      <FactionLogo factionCode={faction} isLabelHidden size={14} />
      {getFactionByCode(faction)?.displayName ?? faction}
    </>
  );
  switch (problem.kind) {
    case "uneven":
      return (
        <>
          <span aria-hidden="true" className={css(styles.swatch)} />
          Uneven {tiles(tileList(problem.tiles))}
        </>
      );
    case "extra-hq":
      return (
        <>
          {army(problem.faction)} · {problem.tiles.length} HQs {tiles(tileList(problem.tiles))}
        </>
      );
    case "no-hq":
      return <>{army(problem.faction)} · no HQ</>;
    case "no-build":
      return <>{army(problem.faction)} · can't build</>;
    case "empty":
      return (
        <>
          {problem.factions.map((faction) => (
            <FactionLogo factionCode={faction} isLabelHidden key={faction} size={14} />
          ))}
          {problem.factions.length} {problem.factions.length === 1 ? "seat" : "seats"} empty
        </>
      );
  }
}

const styles = {
  sheet: css.raw({
    position: "relative",
    display: "grid",
    flexShrink: "0",
    gap: { base: "2", _short: "1.5" },
    paddingBlock: { base: "[10px 12px]", _short: "[8px 12px]" },
    paddingInline: "3",
    overflow: "hidden",
    backgroundColor: "sheet",
    boxShadow: "0 0 0 1px {colors.rule}",
  }),
  verdict: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: { base: "32px", _short: "28px" },
    fontSize: "14.5",
    fontWeight: "650",
  }),
  verdictWarn: css.raw({ color: "warn" }),
  problems: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    alignItems: "center",
    rowGap: "1",
  }),
  count: css.raw({ textStyle: "figure", color: "text.secondary" }),
  stepKey: css.raw({ blockSize: { base: "32px", _coarse: "32px" }, minInlineSize: "34px" }),
  focused: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    gridColumn: "1 / -1",
    paddingInlineStart: "7",
    color: "text",
    fontSize: "14",
    fontWeight: "600",
    whiteSpace: "nowrap",
  }),
  tiles: css.raw({ textStyle: "figure", color: "text.secondary" }),
  swatch: css.raw({
    flexShrink: "0",
    inlineSize: "16px",
    blockSize: "16px",
    boxShadow:
      "inset 0 0 0 1px {colors.ink.950}, inset 0 0 0 4px {colors.warn}, inset 0 0 0 5px {colors.ink.950}",
  }),
  rankCue: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    paddingBlockStart: "2.5",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
    color: "text.secondary",
    fontSize: "12.5",
    fontWeight: "500",
  }),
  keys: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "44px 44px 1fr",
    gap: "2",
  }),
  historyKey: css.raw({
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: { base: "48px", _short: "44px", _coarse: { base: "48px", _short: "44px" } },
    paddingInline: "0",
  }),
  saveKey: css.raw({
    blockSize: { base: "48px", _short: "44px", _coarse: { base: "48px", _short: "44px" } },
    fontSize: "16",
    fontWeight: "700",
  }),
};
