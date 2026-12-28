/*
 * Home with nothing to play: a fight to pick rather than an empty state.
 */

import { SegmentedControl } from "#/ui/SegmentedControl.tsx";
import { useId, useState, type ReactNode } from "react";
import { coHomeArmies } from "#/co_home.ts";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { useCpuMatch } from "#/home/useCpuMatch.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { aiProfileDisplays, aiSeatName, DEFAULT_AI_PROFILE_ID } from "#/matches/ai_profiles.ts";
import type { AiProfileId } from "#/matches/schemas.ts";
import { CoBrief, coBriefIds } from "#/play/CoBrief.tsx";
import { FrontLine } from "#/play/FrontLine.tsx";
import { useOpeningCo, FIRST_CO_ID } from "#/play/opening_co.ts";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { IconBack, IconNext } from "#/ui/icons.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

const CPU_LEVELS = aiProfileDisplays.map(({ id, label }) => ({ value: id, label }));

/** The stage of a fight on `maps`, at least one, over its commanders and what stands beside them. */
export function Challenge({
  maps,
  side,
}: {
  maps: readonly MapCatalogEntry[];
  /** Beside the roster; `army` is the one the player would fly here. */
  side: (army: string | null) => ReactNode;
}) {
  const [mapIndex, setMapIndex] = useState(0);
  const [tier, setTier] = useState<AiProfileId>(DEFAULT_AI_PROFILE_ID);
  const [pickedCoId, setCoId] = useState<number | null>(null);
  const coId = useOpeningCo({});
  const map = maps[mapIndex % maps.length]!;
  const chosen = pickedCoId ?? coId ?? FIRST_CO_ID;
  const match = useCpuMatch({ coId: chosen, map, tier });
  const turn = (by: number) => setMapIndex((index) => (index + by + maps.length) % maps.length);

  return (
    <>
      <FrontLine
        call={
          <div className={css(styles.call)}>
            <div className={css(styles.map)}>
              {maps.length > 1 ? (
                <Button
                  icon={<IconBack />}
                  isIconOnly
                  label="Previous map"
                  onClick={() => turn(-1)}
                  css={quietKey.outline}
                />
              ) : null}
              <h2 aria-live="polite" className={css(styles.mapName)}>
                {map.name}
              </h2>
              {maps.length > 1 ? (
                <Button
                  icon={<IconNext />}
                  isIconOnly
                  label="Next map"
                  onClick={() => turn(1)}
                  css={quietKey.outline}
                />
              ) : null}
            </div>
            <SegmentedControl
              css={styles.tier}
              itemCss={styles.tierItem}
              label="CPU level"
              onChange={setTier}
              options={CPU_LEVELS}
              value={tier}
            />
            <Button
              clickAction={match.start}
              data-go=""
              isDisabled={match.isKeyDisabled}
              isLoading={match.isStarting}
              label="Play the CPU"
              size="lg"
              variant="primary"
              css={styles.go}
            />
            <CpuProblem match={match} css={styles.problem} />
          </div>
        }
        far={{ coKey: null, factionCode: match.cpuFaction, name: aiSeatName(tier) }}
        map={map}
        near={{ coKey: getCoById(chosen)?.key ?? null, factionCode: match.playerFaction }}
        title="Pick a fight"
      />
      <div className={css(styles.under)}>
        <Roster armyCode={match.playerFaction} chosen={chosen} onPick={setCoId} />
        {side(match.playerFaction)}
      </div>
    </>
  );
}

/** Why the match did not start, with the way on. */
export function CpuProblem({
  match,
  css: cssProp,
}: {
  match: ReturnType<typeof useCpuMatch>;
  css?: SystemStyleObject;
}) {
  if (match.problem === null) return null;
  const isStart = match.problem === "start";
  return (
    <div className={css({ display: "flex", flexDirection: "column" }, cssProp)}>
      <Banner
        onRetry={isStart ? match.start : match.retryMap}
        title={isStart ? "The match could not be created" : "The map could not be loaded"}
      />
    </div>
  );
}

function Roster({
  armyCode,
  chosen,
  onPick,
}: {
  armyCode: string | null;
  chosen: number;
  onPick: (coId: number) => void;
}) {
  const briefId = useId();
  return (
    <div
      data-army={armyCode ?? undefined}
      className={css(styles.roster, { backgroundColor: "army.wash" })}
    >
      <CoBrief coId={chosen} factionCode={armyCode} id={briefId} />
      <div aria-label="Your commander" role="group" className={css(styles.faces)}>
        {coHomeArmies.flatMap(({ cos, factionCode }) =>
          cos.map((member) => {
            const isChosen = member.awbwId === chosen;
            const ground = isChosen ? (armyCode ?? factionCode) : factionCode;
            return (
              <button
                data-army={ground}
                aria-describedby={coBriefIds(briefId, member.key)}
                aria-label={member.displayName}
                aria-pressed={isChosen}
                key={member.key}
                onClick={() => onPick(member.awbwId)}
                title={member.displayName}
                type="button"
                className={css(
                  styles.face,
                  {
                    backgroundColor: {
                      base: isChosen ? "army.accent" : "army.wash",
                      _hover: "army.accent",
                    },
                  },
                  isChosen && styles.faceChosen,
                )}
              >
                <CoFace coKey={member.key} isDecorative size="md" css={styles.bare} />
              </button>
            );
          }),
        )}
      </div>
    </div>
  );
}

const styles = {
  under: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: { base: "minmax(0, 1fr) 366px", _belowRail: "minmax(0, 1fr)" },
    gap: "[3px]",
    paddingBlockEnd: "[3px]",
  }),
  call: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: { base: "minmax(0, 1fr) auto", _phone: "minmax(0, 1fr)" },
    gap: "[12px 20px]",
  }),
  map: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "3",
    minInlineSize: "0",
  }),
  mapName: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    color: "inherit",
    fontSize: "18",
    fontStretch: "105%",
    fontWeight: "900",
    letterSpacing: "0",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  tier: css.raw({ inlineSize: { base: "auto", _phone: "100%" } }),
  tierItem: css.raw({ flex: { _phone: "1" } }),
  go: css.raw({
    gridColumn: "1 / -1",
    minBlockSize: { base: "72px", _phone: "58px" },
    fontSize: "[23px]",
  }),
  problem: css.raw({ gridColumn: "1 / -1" }),
  roster: css.raw({ display: "flex", flexDirection: "column", gap: "0", color: "text" }),
  faces: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "repeat(14, 64px)", _belowRail: "repeat(auto-fill, 64px)" },
    justifyContent: "space-between",
    gap: "[14px 6px]",
    paddingBlock: "[6px 20px]",
    paddingInline: { base: "5", _phone: "4" },
  }),
  face: css.raw({
    display: "block",
    inlineSize: "64px",
    blockSize: "64px",
    padding: "0",
    borderStyle: "none",
    cursor: "pointer",
    outline: { base: "none", _focusVisible: "4px solid {colors.text}" },
    outlineOffset: { _focusVisible: "3px" },
  }),
  faceChosen: css.raw({ boxShadow: "0 0 0 4px {colors.text}" }),
  bare: css.raw({ backgroundColor: "transparent" }),
};
