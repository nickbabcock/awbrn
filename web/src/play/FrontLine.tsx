import { Heading } from "@astryxdesign/core/Heading";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { getCoPortrait } from "#/components/co_portraits.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { getCoFullArt } from "#/components/co_full_art.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getFactionByCode } from "#/factions.ts";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { fitHeadline, frontMapScale, frontShape } from "#/play/front_shape.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

/** Who stands on one side of a front. A side nobody is known on has neither. */
export interface FrontArmy {
  coKey: string | null;
  factionCode: string | null;
  /** Who plays it, over their ground, and their profile. */
  name?: string;
  userId?: string | null;
  /** Its commander is still being read: nothing stands in for them. */
  isAwaited?: boolean;
  /** Under the name: the rest of a crowded table. */
  under?: ReactNode;
}

/** Too narrow for the keys to stand between the two armies: they run under them. */
const NO_PLATE = "@media (max-width: 1399px)";

/** How far each row of ground reaches, in tiles, at each width. */
const REACH = {
  near: {
    desk: [15, 15, 14, 11, 9, 10, 11, 9, 11, 10, 9, 8, 9, 8],
    tablet: [9, 9, 8, 7, 6, 7, 7, 6, 7, 6, 6, 5],
    phone: [20, 20, 3, 4, 3, 4, 4, 3],
    sideways: [9, 9, 6, 5, 5],
  },
  far: {
    desk: [7, 7, 7, 7, 6, 5, 7, 6, 5, 6, 7, 5, 6, 7],
    tablet: [5, 5, 5, 5, 4, 3, 5, 4, 3, 4, 5, 3],
    phone: [0, 0, 4, 4, 3, 3, 4, 3],
    sideways: [4, 4, 3, 3, 3],
  },
} as const;

/**
 * The map between two armies and their commanders, with what to do next at its foot. Pointing
 * at the key there moves the near front up.
 */
export function FrontLine({
  call,
  far,
  headingId,
  isCallFitted = false,
  isCallHiddenOnPhone = false,
  isShort = false,
  isTall = false,
  map,
  near,
  over,
  title,
}: {
  call?: ReactNode;
  far?: FrontArmy;
  headingId?: string;
  /** Only keys: the plate is as wide as they are. */
  isCallFitted?: boolean;
  /** A phone keeps these keys under the thumb instead. */
  isCallHiddenOnPhone?: boolean;
  /** Half the height, over a page with work of its own. */
  isShort?: boolean;
  /** Room for a form on a desktop, whose errors grow it up toward the title. */
  isTall?: boolean;
  map: Pick<MapCatalogEntry, "height" | "screenshot" | "width"> | null;
  near: FrontArmy;
  /** Under the title, on the near army's ground. */
  over?: ReactNode;
  title: string;
}) {
  return (
    <VStack gap={0} xstyle={[styles.stage, stylex.defaultMarker()]}>
      <VStack
        gap={0}
        xstyle={[styles.field, isShort && styles.fieldShort, isTall && styles.fieldTall]}
      >
        {map ? <FrontMap map={map} /> : null}
        {far ? <Ground army={far} side="far" /> : null}
        <Ground army={near} side="near" />
        {far ? <Commander army={far} isShort={isShort} side="far" /> : null}
        <Commander army={near} isShort={isShort} side="near" />
        <VStack gap={0} xstyle={[styles.say, styles.ink(near.factionCode)]}>
          <Heading
            id={headingId}
            level={1}
            tabIndex={-1}
            xstyle={[
              styles.title,
              styles.titleSize(
                fitHeadline(title, 640, isShort ? 64 : 92, 24),
                fitHeadline(title, 395, 56),
                fitHeadline(title, 352, 50),
              ),
            ]}
          >
            {title}
          </Heading>
          <VisuallyHidden>{armyWords(near).replace(/^, /, "")}</VisuallyHidden>
          {over}
        </VStack>
        {far?.name ? (
          <VStack gap={0} xstyle={[styles.sayFar, styles.ink(far.factionCode)]}>
            <HStack as="span" align="center" xstyle={styles.foe}>
              {far.factionCode ? (
                <FactionLogo factionCode={far.factionCode} isLabelHidden size={14} />
              ) : null}
              <b
                {...stylex.props(
                  styles.foeName,
                  styles.foeSize(fitHeadline(far.name, 235, 42), fitHeadline(far.name, 128, 26)),
                )}
              >
                {far.userId ? (
                  <PlayerLink userId={far.userId}>
                    <span {...stylex.props(styles.foeLink)}>{far.name}</span>
                  </PlayerLink>
                ) : (
                  far.name
                )}
              </b>
              <VisuallyHidden>{armyWords(far)}</VisuallyHidden>
            </HStack>
            {far.under}
          </VStack>
        ) : null}
      </VStack>
      {call ? (
        <VStack
          xstyle={[
            styles.call,
            isCallFitted && styles.callFitted,
            isCallHiddenOnPhone && styles.notPhone,
          ]}
        >
          {call}
        </VStack>
      ) : null}
    </VStack>
  );
}

/** The commander and army a picture shows, in words. */
export function armyWords({ coKey, factionCode }: FrontArmy): string {
  const parts = [
    coKey ? getCoPortrait(coKey)?.displayName : null,
    factionCode ? getFactionByCode(factionCode)?.displayName : null,
  ].filter(Boolean);
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

function FrontMap({ map }: { map: Pick<MapCatalogEntry, "height" | "screenshot" | "width"> }) {
  const scale = frontMapScale(map.width, map.height);
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <img
      alt=""
      draggable={false}
      fetchPriority="high"
      height={picture.height * scale}
      src={map.screenshot.full}
      width={picture.width * scale}
      {...stylex.props(
        styles.map,
        styles.mapAt((picture.width * scale) / 2, (picture.height + 16) * (scale / 2)),
      )}
    />
  );
}

function Ground({ army, side }: { army: FrontArmy; side: "near" | "far" }) {
  const code = army.factionCode;
  const { desk, tablet, phone, sideways } = REACH[side];
  const shape = (inset: number) =>
    styles.shape(
      frontShape(desk, side, { inset }),
      frontShape(tablet, side, { inset }),
      frontShape(phone, side, { inset }),
      frontShape(sideways, side, { inset }),
    );
  return (
    <Stack aria-hidden="true" as="span" xstyle={[styles.ground, side === "near" && styles.lean]}>
      <Stack
        as="span"
        xstyle={[
          styles.layer,
          shape(0),
          styles.fill(code ? factionColorVar(code, "dark") : awbrnVars.ink300),
        ]}
      />
      <Stack
        as="span"
        xstyle={[
          styles.layer,
          shape(1),
          styles.fill(code ? factionColorVar(code, "accent") : awbrnVars.ink200),
        ]}
      />
    </Stack>
  );
}

/** The commander at 2x, cut off by the foot of the map, or a question mark for one not known. */
function Commander({
  army,
  isShort,
  side,
}: {
  army: FrontArmy;
  isShort: boolean;
  side: "near" | "far";
}) {
  return (
    <Stack
      aria-hidden="true"
      as="span"
      xstyle={[
        styles.stand,
        side === "near" ? styles.standNear : styles.standFar,
        isShort && (side === "near" ? styles.standNearShort : styles.standFarShort),
        styles.ink(army.factionCode),
      ]}
    >
      {getCoFullArt(army.coKey) ? (
        <CoArt
          coKey={army.coKey}
          facing={side === "near" ? "right" : "left"}
          x="0px"
          // Von Bolt's chair reaches over his head, and would stand in the title.
          y={isShort && army.coKey === "von-bolt" ? 48 : 0}
        />
      ) : army.isAwaited ? null : (
        <b {...stylex.props(styles.unknown)}>?</b>
      )}
    </Stack>
  );
}

const styles = stylex.create({
  stage: {
    position: "relative",
    "--spare": {
      default: "max(0px, calc((100vw - 1440px) / 2))",
      [pageLayout.belowRailMedia]: "0px",
    },
    backgroundColor: awbrnVars.ink900,
  },
  field: {
    position: "relative",
    overflow: "hidden",
    blockSize: {
      default: "536px",
      [pageLayout.uprightPhoneMedia]: "384px",
      // Short of the tab bar by the height of a key.
      [pageLayout.sidewaysPhoneMedia]: "180px",
      [pageLayout.sidewaysWidePhoneMedia]: "200px",
    },
    backgroundColor: awbrnVars.ink800,
  },
  fieldTall: {
    minBlockSize: { default: null, "@media (min-width: 1400px)": "640px" },
  },
  fieldShort: {
    blockSize: { default: "336px", [pageLayout.sidewaysMedia]: "200px" },
  },
  map: {
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
    userSelect: "none",
  },
  mapAt: (halfWidth: number, middle: number) => ({
    left: {
      default: `calc(round(50%, 1px) + 65px - ${halfWidth}px)`,
      [pageLayout.belowRailMedia]: `calc(round(50%, 1px) - ${halfWidth}px)`,
    },
    top: `calc(round(46%, 1px) - ${middle}px)`,
  }),
  ground: {
    position: "absolute",
    inset: 0,
  },
  // The near army leans in when its key is pointed at.
  lean: {
    transform: {
      default: null,
      [stylex.when.ancestor(":has([data-go]:hover, [data-go]:focus-visible)")]: "translateX(48px)",
    },
    transitionProperty: "transform",
    transitionDuration: { default: "160ms", [pageLayout.reducedMotionMedia]: "0s" },
    transitionTimingFunction: "steps(3, jump-start)",
  },
  layer: {
    position: "absolute",
    inset: 0,
  },
  shape: (desk: string, tablet: string, phone: string, sideways: string) => ({
    clipPath: {
      default: desk,
      [pageLayout.tabletMedia]: tablet,
      [pageLayout.uprightPhoneMedia]: phone,
      [pageLayout.sidewaysPhoneMedia]: sideways,
    },
  }),
  fill: (color: string) => ({
    backgroundColor: color,
  }),
  ink: (code: string | null) => ({
    color: code ? factionColorVar(code, "on") : awbrnVars.ink900,
  }),
  stand: {
    position: "absolute",
    inlineSize: 0,
    blockSize: 0,
  },
  standNear: {
    left: {
      default: "calc(var(--spare) + 200px)",
      [pageLayout.tabletMedia]: "150px",
      [pageLayout.uprightPhoneMedia]: "86px",
      [pageLayout.sidewaysPhoneMedia]: "120px",
    },
    top: {
      default: "212px",
      [pageLayout.uprightPhoneMedia]: "126px",
      [pageLayout.sidewaysMedia]: "84px",
    },
  },
  standFar: {
    left: {
      default: "calc(100% - var(--spare) - 168px)",
      [pageLayout.tabletMedia]: "calc(100% - 116px)",
      [pageLayout.uprightPhoneMedia]: "calc(100% - 80px)",
      [pageLayout.sidewaysPhoneMedia]: "calc(100% - 96px)",
    },
    top: {
      default: "150px",
      [pageLayout.uprightPhoneMedia]: "196px",
      [pageLayout.sidewaysMedia]: "74px",
    },
  },
  // Clear of the title.
  standNearShort: {
    top: {
      default: "128px",
      [pageLayout.uprightPhoneMedia]: "120px",
      [pageLayout.sidewaysMedia]: "106px",
    },
  },
  standFarShort: {
    top: {
      default: "110px",
      [pageLayout.uprightPhoneMedia]: "172px",
      [pageLayout.sidewaysMedia]: "74px",
    },
  },
  unknown: {
    position: "absolute",
    transform: "translate(-50%, -4%)",
    fontSize: { default: "240px", [pageLayout.uprightPhoneMedia]: "150px" },
    fontStretch: "125%",
    fontWeight: 900,
    lineHeight: 1,
  },
  say: {
    position: "absolute",
    insetInlineStart: {
      default: "calc(var(--spare) + 26px)",
      [pageLayout.uprightPhoneMedia]: "16px",
    },
    insetBlockStart: { default: "24px", [pageLayout.uprightPhoneMedia]: "14px" },
    alignItems: "flex-start",
  },
  title: {
    color: "inherit",
    letterSpacing: "-0.035em",
    lineHeight: 1,
    outlineColor: "currentColor",
    // One line where it fits. A lobby may be named in 80 letters, which wrap.
    maxInlineSize: {
      default: "660px",
      [pageLayout.tabletMedia]: "410px",
      [pageLayout.uprightPhoneMedia]: "calc(100vw - 20px)",
      [pageLayout.sidewaysPhoneMedia]: "410px",
    },
    overflowWrap: "anywhere",
  },
  titleSize: (desk: number, tablet: number, phone: number) => ({
    fontSize: {
      default: `${desk}px`,
      [pageLayout.tabletMedia]: `${tablet}px`,
      // Sized for a phone 390px wide, and smaller on a narrower one.
      [pageLayout.uprightPhoneMedia]: `clamp(16px, ${(phone / 3.9).toFixed(2)}vw, ${phone}px)`,
      [pageLayout.sidewaysPhoneMedia]: `${tablet}px`,
    },
  }),
  sayFar: {
    position: "absolute",
    insetInlineEnd: {
      default: "calc(var(--spare) + 26px)",
      [pageLayout.uprightPhoneMedia]: "14px",
    },
    insetBlockStart: { default: "26px", [pageLayout.uprightPhoneMedia]: "108px" },
    alignItems: "flex-end",
    gap: "8px",
    maxInlineSize: {
      default: "300px",
      [pageLayout.tabletMedia]: "220px",
      [pageLayout.uprightPhoneMedia]: "176px",
      [pageLayout.sidewaysPhoneMedia]: "176px",
    },
  },
  foe: {
    gap: "8px",
    maxInlineSize: "100%",
  },
  foeName: {
    minInlineSize: 0,
    overflow: "hidden",
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.025em",
    lineHeight: 1.15,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  foeLink: {
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  foeSize: (desk: number, phone: number) => ({
    fontSize: {
      default: `${desk}px`,
      [pageLayout.belowRailMedia]: `${phone}px`,
    },
  }),
  notPhone: {
    display: { default: "flex", [pageLayout.phoneMedia]: "none" },
  },
  call: {
    position: { default: "absolute", [NO_PLATE]: "relative" },
    insetInlineStart: { default: "calc(var(--spare) + 420px)", [NO_PLATE]: 0 },
    insetInlineEnd: { default: "calc(var(--spare) + 344px)", [NO_PLATE]: 0 },
    insetBlockEnd: { default: "28px", [NO_PLATE]: 0 },
    boxSizing: "border-box",
    padding: { default: "18px 18px 18px 22px", [NO_PLATE]: "14px 16px 16px" },
    backgroundColor: awbrnVars.ink900,
    boxShadow: {
      default: `0 0 0 3px ${awbrnVars.textOnInkStrong}`,
      [NO_PLATE]: "none",
    },
    color: awbrnVars.textOnInkStrong,
  },
  callFitted: {
    inlineSize: { default: "fit-content", [NO_PLATE]: "auto" },
    marginInline: "auto",
    padding: "14px 16px",
  },
});
