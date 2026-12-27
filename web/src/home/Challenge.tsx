/*
 * Home with nothing to play: a fight to pick rather than an empty state.
 */

import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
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
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconBack, IconNext } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { quietKey } from "#/ui/quietKey.ts";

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
          <VStack xstyle={styles.call}>
            <HStack align="center" justify="between" xstyle={styles.map}>
              {maps.length > 1 ? (
                <Button
                  icon={<Icon icon={IconBack} />}
                  isIconOnly
                  label="Previous map"
                  onClick={() => turn(-1)}
                  xstyle={quietKey.outline}
                />
              ) : null}
              <Heading aria-live="polite" level={2} xstyle={styles.mapName}>
                {map.name}
              </Heading>
              {maps.length > 1 ? (
                <Button
                  icon={<Icon icon={IconNext} />}
                  isIconOnly
                  label="Next map"
                  onClick={() => turn(1)}
                  xstyle={quietKey.outline}
                />
              ) : null}
            </HStack>
            <SegmentedControl
              label="CPU level"
              onChange={(value) => setTier(value as AiProfileId)}
              value={tier}
              xstyle={styles.tier}
            >
              {aiProfileDisplays.map((profile) => (
                <SegmentedControlItem
                  key={profile.id}
                  label={profile.label}
                  value={profile.id}
                  xstyle={styles.tierItem}
                />
              ))}
            </SegmentedControl>
            <Button
              clickAction={match.start}
              data-go=""
              isDisabled={match.isKeyDisabled}
              isLoading={match.isStarting}
              label="Play the CPU"
              size="lg"
              variant="primary"
              xstyle={styles.go}
            />
            <CpuProblem match={match} xstyle={styles.problem} />
          </VStack>
        }
        far={{ coKey: null, factionCode: match.cpuFaction, name: aiSeatName(tier) }}
        map={map}
        near={{ coKey: getCoById(chosen)?.key ?? null, factionCode: match.playerFaction }}
        title="Pick a fight"
      />
      <Stack xstyle={styles.under}>
        <Roster armyCode={match.playerFaction} chosen={chosen} onPick={setCoId} />
        {side(match.playerFaction)}
      </Stack>
    </>
  );
}

/** Why the match did not start, with the way on. */
export function CpuProblem({
  match,
  xstyle,
}: {
  match: ReturnType<typeof useCpuMatch>;
  xstyle?: stylex.StyleXStyles;
}) {
  if (match.problem === null) return null;
  const isStart = match.problem === "start";
  return (
    <VStack xstyle={xstyle}>
      <ProblemBanner
        onRetry={isStart ? match.start : match.retryMap}
        title={isStart ? "The match could not be created" : "The map could not be loaded"}
      />
    </VStack>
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
    <VStack
      gap={0}
      xstyle={[
        styles.roster,
        styles.ground(armyCode ? factionColorVar(armyCode, "wash") : awbrnVars.ink800),
      ]}
    >
      <CoBrief coId={chosen} factionCode={armyCode} id={briefId} />
      <div aria-label="Your commander" role="group" {...stylex.props(styles.faces)}>
        {coHomeArmies.flatMap(({ cos, factionCode }) =>
          cos.map((member) => {
            const isChosen = member.awbwId === chosen;
            const ground = isChosen ? (armyCode ?? factionCode) : factionCode;
            return (
              <button
                aria-describedby={coBriefIds(briefId, member.key)}
                aria-label={member.displayName}
                aria-pressed={isChosen}
                key={member.key}
                onClick={() => onPick(member.awbwId)}
                title={member.displayName}
                type="button"
                {...stylex.props(
                  styles.face,
                  styles.faceGround(
                    factionColorVar(ground, isChosen ? "accent" : "wash"),
                    factionColorVar(ground, "accent"),
                  ),
                  isChosen && styles.faceChosen,
                )}
              >
                <CoFace coKey={member.key} isDecorative size="md" xstyle={styles.bare} />
              </button>
            );
          }),
        )}
      </div>
    </VStack>
  );
}

const styles = stylex.create({
  under: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) 366px",
      [pageLayout.belowRailMedia]: "minmax(0, 1fr)",
    },
    gap: "3px",
    paddingBlockEnd: "3px",
  },
  call: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) auto",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    gap: "12px 20px",
  },
  map: {
    gap: "12px",
    minInlineSize: 0,
  },
  mapName: {
    minInlineSize: 0,
    overflow: "hidden",
    color: "inherit",
    fontSize: "18px",
    fontStretch: "105%",
    fontWeight: 900,
    letterSpacing: 0,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  tier: {
    inlineSize: { default: "auto", [pageLayout.phoneMedia]: "100%" },
  },
  tierItem: {
    flex: { default: null, [pageLayout.phoneMedia]: "1" },
  },
  go: {
    gridColumn: "1 / -1",
    minBlockSize: { default: "72px", [pageLayout.phoneMedia]: "58px" },
    fontSize: "23px",
  },
  problem: {
    gridColumn: "1 / -1",
  },
  roster: {
    color: awbrnVars.textOnInkStrong,
  },
  ground: (color: string) => ({
    backgroundColor: color,
  }),
  faces: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(14, 64px)",
      [pageLayout.belowRailMedia]: "repeat(auto-fill, 64px)",
    },
    justifyContent: "space-between",
    gap: "14px 6px",
    paddingBlock: "6px 20px",
    paddingInline: { default: "20px", [pageLayout.phoneMedia]: "16px" },
  },
  face: {
    display: "block",
    inlineSize: "64px",
    blockSize: "64px",
    padding: 0,
    borderStyle: "none",
    cursor: "pointer",
    outline: {
      default: "none",
      ":focus-visible": `4px solid ${awbrnVars.textOnInkStrong}`,
    },
    outlineOffset: { default: null, ":focus-visible": "3px" },
  },
  faceGround: (color: string, hover: string) => ({
    backgroundColor: {
      default: color,
      ":hover": { default: color, [pageLayout.hoverMedia]: hover },
    },
  }),
  faceChosen: {
    boxShadow: `0 0 0 4px ${awbrnVars.textOnInkStrong}`,
  },
  bare: {
    backgroundColor: "transparent",
  },
});
